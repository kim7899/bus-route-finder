
import { randomUUID } from 'node:crypto';

export function createPaymentHandler({ db, requireUser }) {
  const send = (res, status, body) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify(body));
  };

  function error(status, message) {
    return Object.assign(new Error(message), { status });
  }

  async function readBody(req) {
    let raw = '';

    for await (const chunk of req) {
      raw += chunk.toString();

      if (Buffer.byteLength(raw) > 16384) {
        throw error(413, '요청 데이터가 너무 큽니다.');
      }
    }

    try {
      const body = JSON.parse(raw);

      if (!body || typeof body !== 'object' ||
          Array.isArray(body)) {
        throw new Error();
      }

      return body;
    } catch {
      throw error(400, '잘못된 JSON 요청입니다.');
    }
  }

  function config() {
    const clientKey = process.env.TOSS_CLIENT_KEY;
    const secretKey = process.env.TOSS_SECRET_KEY;
    const amount = Number(process.env.BUS_FARE_KRW);

    if (!clientKey?.startsWith('test_') ||
        !secretKey?.startsWith('test_') ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 || amount > 2147483647) {
      throw error(503, '테스트 결제 설정을 확인하세요.');
    }

    return { clientKey, secretKey, amount };
  }

  function parseReservation(value) {
    return typeof value === 'string'
      ? JSON.parse(value)
      : value;
  }

  async function tossRequest(path, method, body, idemKey) {
    const { secretKey } = config();

    const headers = {
      Authorization: 'Basic ' +
        Buffer.from(secretKey + ':').toString('base64'),
      'Content-Type': 'application/json'
    };

    if (idemKey) {
      headers['Idempotency-Key'] = idemKey;
    }

    const response = await fetch(
      'https://api.tosspayments.com/v1/payments' + path,
      {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(12000)
      }
    );

    const data = await response.json();

    if (!response.ok) {
      throw error(502, '토스 결제 처리 실패: ' +
        (data.code || 'UNKNOWN'));
    }

    return data;
  }

  async function createOrder(user, body) {
    const { clientKey, amount } = config();
    const { reservationId, leg } = body;

    if (typeof reservationId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,36}$/.test(reservationId) ||
        !Number.isSafeInteger(leg) || leg <= 0 ||
        leg > 2147483647) {
      throw error(400, '예약 ID 또는 탑승 구간 오류');
    }

    const conn = await db.getConnection();

    try {
      await conn.beginTransaction();

      // 예약을 잠가 동일 구간 주문의 동시 생성을 방지한다.
      const [reservations] = await conn.execute(
        `SELECT reservation_data
         FROM mobile_reservations
         WHERE id = ? AND user_id = ?
         FOR UPDATE`,
        [reservationId, user.id]
      );

      if (!reservations.length) {
        throw error(404, '예약을 찾을 수 없습니다.');
      }

      const reservation = parseReservation(
        reservations[0].reservation_data
      );

      const [existing] = await conn.execute(
        `SELECT p.order_id, p.order_name, p.amount, p.status
         FROM payments p
         JOIN rides r ON r.id = p.ride_id
         WHERE r.mobile_reservation_id = ?
           AND r.leg = ?
           AND p.user_id = ?
         FOR UPDATE`,
        [reservationId, leg, user.id]
      );

      if (existing.length > 1) {
        throw error(409, '중복 주문을 확인해야 합니다.');
      }

      if (existing.length) {
        const p = existing[0];

        if (!['PENDING', 'PAID'].includes(p.status)) {
          throw error(409, '처리할 수 없는 주문 상태입니다.');
        }

        await conn.commit();

        return {
          orderId: p.order_id,
          orderName: p.order_name || '버스 이용 요금',
          amount: p.amount,
          clientKey,
          paid: p.status === 'PAID'
        };
      }

      // 테스트용: 앱에 동기화된 하차 기록을 확인한다.
      if (reservation.pendingPaymentLeg !== leg ||
          reservation.completedRideLegs !== leg ||
          reservation.boardingStatus === 'BOARDED') {
        throw error(409, '결제 가능한 하차 기록이 없습니다.');
      }

      const [ride] = await conn.execute(
        `INSERT INTO rides
          (reservation_id, mobile_reservation_id,
           leg, dropped_off_at, fare, status)
         VALUES (NULL, ?, ?, NOW(), ?, 'COMPLETED')
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [reservationId, leg, amount]
      );

      const orderId = 'BUS-' + randomUUID();
      const orderName = '버스 이용 요금';

      await conn.execute(
        `INSERT INTO payments
          (ride_id, user_id, order_id, order_name,
           amount, status)
         VALUES (?, ?, ?, ?, ?, 'PENDING')`,
        [ride.insertId, user.id, orderId, orderName, amount]
      );

      await conn.commit();

      return {
        orderId,
        orderName,
        amount,
        clientKey,
        paid: false
      };

    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  async function confirmPayment(user, body) {
    config();

    const { orderId, paymentKey, amount } = body;

    if (typeof orderId !== 'string' ||
        orderId.length < 6 || orderId.length > 100 ||
        typeof paymentKey !== 'string' ||
        !paymentKey.length || paymentKey.length > 255 ||
        !Number.isSafeInteger(amount) || amount <= 0) {
      throw error(400, '결제 승인 정보가 올바르지 않습니다.');
    }

    const [rows] = await db.execute(
      `SELECT id, order_id, amount, status, payment_key
       FROM payments
       WHERE order_id = ? AND user_id = ?`,
      [orderId, user.id]
    );

    if (!rows.length) {
      throw error(404, '결제 주문을 찾을 수 없습니다.');
    }

    const payment = rows[0];

    if (Number(payment.amount) !== amount) {
      throw error(400, '결제 금액이 일치하지 않습니다.');
    }

    if (payment.status === 'PAID') {
      if (payment.payment_key !== paymentKey) {
        throw error(409, '결제 키가 일치하지 않습니다.');
      }

      return { paid: true, orderId };
    }

    if (payment.status !== 'PENDING') {
      throw error(409, '승인할 수 없는 주문입니다.');
    }

    let result;

    try {
      result = await tossRequest(
        '/confirm',
        'POST',
        { orderId, paymentKey, amount },
        orderId
      );
    } catch {
      // 승인 응답 유실 또는 이미 승인된 결제 복구
      result = await tossRequest(
        '/' + encodeURIComponent(paymentKey),
        'GET'
      );
    }

    if (result.status !== 'DONE' ||
        result.orderId !== orderId ||
        result.paymentKey !== paymentKey ||
        result.totalAmount !== amount) {
      throw error(409, '토스 결제 승인 결과가 일치하지 않습니다.');
    }

    const conn = await db.getConnection();

    try {
      await conn.beginTransaction();

      const [locked] = await conn.execute(
        `SELECT status, payment_key
         FROM payments
         WHERE id = ? AND user_id = ?
         FOR UPDATE`,
        [payment.id, user.id]
      );

      if (!locked.length) {
        throw error(404, '결제 기록이 없습니다.');
      }

      const current = locked[0];

      if (current.status === 'PAID') {
        if (current.payment_key !== paymentKey) {
          throw error(409, '기존 결제 키와 일치하지 않습니다.');
        }
      } else {
        if (current.status !== 'PENDING') {
          throw error(409, '결제 상태가 변경되었습니다.');
        }

        await conn.execute(
          `UPDATE payments
           SET status = 'PAID',
               payment_key = ?,
               method = ?,
               paid_at = NOW()
           WHERE id = ?`,
          [paymentKey, result.method || null, payment.id]
        );
      }

      await conn.commit();

      return { paid: true, orderId };

    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  }

  return async function paymentHandler(req, res, pathname) {
    if (req.method !== 'POST') {
      return send(res, 405, {
        error: { message: 'POST 요청만 지원합니다.' }
      });
    }

    try {
      const user = await requireUser(req, res);
      if (!user) return;

      const body = await readBody(req);
      let result;

      if (pathname === '/api/payments/order') {
        result = await createOrder(user, body);
      } else if (pathname === '/api/payments/confirm') {
        result = await confirmPayment(user, body);
      } else {
        throw error(404, '존재하지 않는 결제 API입니다.');
      }

      return send(res, 200, result);

    } catch (e) {
      console.error('결제 처리 실패:', e.code || e.status || 'INTERNAL');

      return send(res, e.status || 500, {
        error: {
          message: e.status
            ? e.message
            : '결제 서버 오류입니다. 다시 시도해 주세요.'
        }
      });
    }
  };
}
