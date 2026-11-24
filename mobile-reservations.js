
export const send = (res, code, value) => {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });

  res.end(JSON.stringify(value));
};

export const fail = (res, code, message) => {
  console.error('[Mobile Reservation Error]', code, message);
  return send(res, code, { error: { message } });
};
export function validateReservation(id, value) {
  if (typeof id !== 'string' ||
      !/^[\w-]{1,36}$/.test(id)) {
    throw Error('예약 ID 오류');
  }

  if (value === null) return;

  if (!value || Array.isArray(value) || value.id !== id) {
    throw Error('예약 데이터 오류');
  }

  if (!['PENDING', 'RESERVED', 'BOARDED', 'COMPLETED']
      .includes(value.boardingStatus)) {
    throw Error('예약 상태 오류');
  }

  for (const key of [
    'routeId', 'routeNumber',
    'boardingStopId', 'boardingStopName',
    'alightingStopId', 'alightingStopName'
  ]) {
    if (typeof value[key] !== 'string' ||
        value[key].length > 255) {
      throw Error(`${key} 오류`);
    }
  }

  for (const key of [
    'rideRouteId', 'rideVehicleId', 'rideVehicleNumber',
    'rideAlightingStopId', 'rideAlightingStopName'
  ]) {
    if (value[key] !== undefined &&
        (typeof value[key] !== 'string' ||
         value[key].length > 255)) {
      throw Error(`${key} 오류`);
    }
  }

  if (!Number.isSafeInteger(value.createdAt) ||
      value.createdAt <= 0) {
    throw Error('예약 시각 오류');
  }

  const completed = value.completedRideLegs ?? 0;
  const pending = value.pendingPaymentLeg ?? 0;

  if (!Number.isSafeInteger(completed) ||
      completed < 0 || completed > 2147483647 ||
      !Number.isSafeInteger(pending) ||
      pending < 0 ||
      (pending !== 0 && pending !== completed)) {
    throw Error('탑승 구간 오류');
  }

  if (pending > 0 && value.boardingStatus === 'BOARDED') {
    throw Error('결제 대기 중에는 탑승할 수 없습니다.');
  }

  if (value.rideAlightingStopOrder !== undefined &&
      !Number.isInteger(value.rideAlightingStopOrder)) {
    throw Error('하차 순서 오류');
  }

  if (value.routeSnapshot) {
    if (typeof value.routeSnapshot !== 'string' ||
        value.routeSnapshot.length > 100000) {
      throw Error('경로 크기 오류');
    }

    const route = JSON.parse(value.routeSnapshot);

    if (!Array.isArray(route?.route?.segments)) {
      throw Error('경로 형식 오류');
    }
  }
}

export const serviceDate = (time = Date.now()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(time));

function parseData(value) {
  return typeof value === 'string'
    ? JSON.parse(value)
    : value;
}

async function isPaid(conn, userId, id, leg) {
  const [rows] = await conn.execute(
    `SELECT p.id
     FROM payments p
     JOIN rides r ON r.id = p.ride_id
     WHERE p.user_id = ?
       AND r.mobile_reservation_id = ?
       AND r.leg = ?
       AND p.status = 'PAID'
     LIMIT 1`,
    [userId, id, leg]
  );

  return rows.length > 0;
}

export function createMobileHandler({ db, requireUser }) {
  return async (req, res) => {
    let conn;

    try {
      const user = await requireUser(req, res);
      if (!user) return;

      // 예약 조회
      if (req.method === 'GET') {
        const [rows] = await db.execute(
          `SELECT id, reservation_data
           FROM mobile_reservations
           WHERE user_id = ?
           ORDER BY updated_at DESC`,
          [user.id]
        );

        const reservations = rows.map(row => ({
          ...parseData(row.reservation_data),
          id: row.id
        }));

        return send(res, 200, { reservations });
      }

      if (req.method !== 'POST') {
        return fail(res, 405, 'GET 또는 POST만 지원합니다.');
      }

      req.setEncoding('utf8');

      let raw = '';

      for await (const chunk of req) {
        raw += chunk;

        if (Buffer.byteLength(raw) > 256000) {
          return fail(res, 413, '예약 데이터가 너무 큽니다.');
        }
      }

      let body;

      try {
  body = JSON.parse(raw);
  validateReservation(body.id, body.reservation);
} catch (error) {
  console.error('[Reservation Validation]', error.message);
  return fail(res, 400, '예약 형식과 상태를 확인하세요.');
}

      const { id, reservation } = body;

      conn = await db.getConnection();
      await conn.beginTransaction();

      // 예약 소유권 확인 및 동시 수정 방지
      const [rows] = await conn.execute(
        `SELECT user_id, reservation_data
         FROM mobile_reservations
         WHERE id = ?
         FOR UPDATE`,
        [id]
      );

      const existing = rows[0];

      if (existing &&
          String(existing.user_id) !== String(user.id)) {
        await conn.rollback();
        return fail(res, 403, '다른 사용자의 예약입니다.');
      }

      const previous = existing
        ? parseData(existing.reservation_data)
        : null;

      const oldCompleted = previous?.completedRideLegs ?? 0;
      const oldPending = previous?.pendingPaymentLeg ?? 0;

      // 예약 삭제
      if (reservation === null) {
        if (oldPending > 0 &&
            !(await isPaid(conn, user.id, id, oldPending))) {
          await conn.rollback();

          return fail(res, 409,
            '결제하지 않은 탑승 기록은 삭제할 수 없습니다.');
        }

        await conn.execute(
          `DELETE FROM mobile_reservations
           WHERE id = ? AND user_id = ?`,
          [id, user.id]
        );

        await conn.commit();

        return send(res, 200, { success: true, id });
      }

      const completed = reservation.completedRideLegs ?? 0;
      const pending = reservation.pendingPaymentLeg ?? 0;

      // 이전 탑승 기록으로 되돌리는 요청 방지
      if (completed < oldCompleted ||
          completed > oldCompleted + 1) {
        await conn.rollback();
        return fail(res, 409, '탑승 구간이 올바르지 않습니다.');
      }

      // 미결제 구간을 건너뛰는 요청 방지
      if (oldPending > 0 &&
          (pending !== oldPending ||
           completed !== oldCompleted)) {
        if (!(await isPaid(conn, user.id, id, oldPending))) {
          await conn.rollback();
          return fail(res, 409, '이전 탑승 요금을 결제하세요.');
        }
      }

      // 결제 완료 여부는 DB 기준으로 검증
      if (completed > 0 && pending === 0) {
        if (!(await isPaid(conn, user.id, id, completed))) {
          await conn.rollback();
          return fail(res, 409, '결제 승인 기록이 없습니다.');
        }
      }

      // 이미 결제된 구간이 다시 미결제로 바뀌는 것 방지
      if (pending > 0 &&
          await isPaid(conn, user.id, id, pending)) {
        reservation.pendingPaymentLeg = 0;
      }

      const reservationJson = JSON.stringify(reservation);

      if (existing) {
        await conn.execute(
          `UPDATE mobile_reservations
           SET reservation_data = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND user_id = ?`,
          [reservationJson, id, user.id]
        );
      } else {
        await conn.execute(
          `INSERT INTO mobile_reservations
             (id, user_id, reservation_data)
           VALUES (?, ?, ?)`,
          [id, user.id, reservationJson]
        );
      }

      await conn.commit();

      return send(res, 200, {
        success: true,
        id
      });

    } catch (error) {
      if (conn) await conn.rollback();

      console.error(
        '모바일 예약 처리 실패:',
        error.code || 'INTERNAL'
      );

      return fail(res, 500, '모바일 예약 처리 중 오류가 발생했습니다.');

    } finally {
      if (conn) conn.release();
    }
  };
}
