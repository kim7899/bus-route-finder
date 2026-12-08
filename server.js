import http from 'node:http';
import db from './db.js';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {parseRoutes} from './routes.js';
import { WebSocketServer, WebSocket } from 'ws';
import { createLiveDriverHandler } from './live-driver-service.js';
import { createJinjuProvider } from './jinju-provider.js';
import { createDriverReservationDbAdapter } from './driver-db-compat.js';
import {
  authHandler,
  requireUser
} from './auth-server.js';
import { createPaymentHandler } from './payment-service.js';
import { createMobileHandler } from './mobile-reservations.js';
const root = path.dirname(fileURLToPath(import.meta.url));
try { const env = await readFile(path.join(root, '.env'), 'utf8'); for (const line of env.split(/\r?\n/)) { const match = line.match(/^([A-Z_]+)=(.*)$/); if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, ''); } } catch (error) { if (error.code !== 'ENOENT') throw error; }
const key = process.env.TMAP_API_KEY;
const liveDriverHandler = createLiveDriverHandler({
  db: createDriverReservationDbAdapter(db),
  provider: createJinjuProvider()
});
const paymentHandler = createPaymentHandler({
  db,
  requireUser
});

const mobileHandler = createMobileHandler({
  db,
  requireUser
});
const json = (res, status, body) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(body)); };
const fail = (res,status,code,message,details={}) => json(res,status,{error:{code,message,...details}});
 // 차량별 최신 GPS 위치 저장
const driverLocations = new Map();

// GPS 위치 수신 및 조회


async function driverLocation(req, res, url) {
  

  // 아래 기존 POST / GET 처리 코드는 그대로 유지
  if (req.method === 'POST') {
    let body;

    try {
      body = await readJsonBody(req);
    } catch (error) {
      return fail(res, error.status || 400, 'INVALID_JSON', error.message);
    }

    const { routeId, vehicleId, latitude, longitude, accuracy } = body;

    if (
      typeof routeId !== 'string' || !routeId.trim() ||
      typeof vehicleId !== 'string' || !vehicleId.trim() ||
      routeId.length > 128 || vehicleId.length > 128 ||
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180 ||
      typeof accuracy !== 'number' ||
      !Number.isFinite(accuracy) ||
      accuracy < 0 || accuracy > 100
    ) {
      return fail(res, 400, 'INVALID_LOCATION', 'GPS 데이터가 올바르지 않습니다.');
    }

    const location = {
      routeId,
      vehicleId,
      latitude,
      longitude,
      accuracy,
      updatedAt: Date.now()
    };

    driverLocations.set(vehicleId, location);
    await db.execute(
  `INSERT INTO driver_locations
     (vehicle_id, route_id, latitude, longitude, accuracy, recorded_at)
   VALUES (?, ?, ?, ?, ?, NOW(3))
   ON DUPLICATE KEY UPDATE
     route_id = VALUES(route_id),
     latitude = VALUES(latitude),
     longitude = VALUES(longitude),
     accuracy = VALUES(accuracy),
     recorded_at = NOW(3)`,
  [vehicleId, routeId, latitude, longitude, accuracy]
);

    return json(res, 200, {
      success: true,
      location
    });
  }

  if (req.method === 'GET') {
    const vehicleId = url.searchParams.get('vehicleId');

    if (!vehicleId) {
      return fail(res, 400, 'MISSING_VEHICLE', '차량 ID가 필요합니다.');
    }

    const location = driverLocations.get(vehicleId);

    if (!location || Date.now() - location.updatedAt > 30000) {
      return fail(res, 404, 'LOCATION_NOT_FOUND', '최신 위치 정보가 없습니다.');
    }

    return json(res, 200, { location });
  }

  return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET 또는 POST만 지원합니다.');
}
const validLat = v => v !== null && v !== '' && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 90;
const validLng = v => v !== null && v !== '' && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 180;
const validSearchDttm = value => {
  if (!/^\d{12}$/.test(value)) return false;
  const year=+value.slice(0,4), month=+value.slice(4,6), day=+value.slice(6,8), hour=+value.slice(8,10), minute=+value.slice(10,12);
  const date=new Date(Date.UTC(year,month-1,day,hour,minute));
  return year>=1900 && year<=9999 && date.getUTCFullYear()===year && date.getUTCMonth()===month-1 && date.getUTCDate()===day && hour<=23 && minute<=59;
};
async function upstream(url, options = {}) {
  const response = await fetch(url, { ...options, headers: {'appKey': key, 'Accept':'application/json', ...options.headers}, signal: AbortSignal.timeout(10000)});
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = [data?.error?.message, data?.error?.detail, data?.message, data?.msg, data?.errorMessage, data?.errorMsg].find(value => typeof value === 'string' && value.trim());
    const error = new Error(`TMAP HTTP ${response.status}${detail ? `: ${detail.slice(0, 240)}` : ' 응답 오류'}`);
    error.status = response.status === 429 ? 429 : 502;
    error.upstreamStatus = response.status;
    throw error;
  }
  if (!data) { const error = new Error('TMAP 응답을 읽을 수 없습니다.'); error.status = 502; throw error; }
  return data;
}
async function readJsonBody(req) {
  let text = '';

  for await (const chunk of req) {
    text += chunk.toString();

    if (text.length > 200000) {
      const error = new Error('예약 데이터가 너무 큽니다.');
      error.status = 413;
      throw error;
    }
  }

  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('올바른 JSON 데이터가 아닙니다.');
    error.status = 400;
    throw error;
  }
}

async function mobileReservations(req, res) {
  try {
    // 로그인한 사용자만 접근 가능
    const user = await requireUser(req, res);
    if (!user) return;

    if (req.method === 'GET') {
      const [rows] = await db.execute(
        `SELECT id, reservation_data
         FROM mobile_reservations
         WHERE user_id = ?
         ORDER BY created_at DESC`,
        [user.id]
      );

      const reservations = rows.map(row => {
        const data = typeof row.reservation_data === 'string'
          ? JSON.parse(row.reservation_data)
          : row.reservation_data;

        return { ...data, id: row.id };
      });

      return json(res, 200, { reservations });
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      
      const { id, reservation } = body;

      // Android가 사용하는 UUID 검사
      const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

      if (typeof id !== 'string' || !uuidPattern.test(id)) {
        return fail(
          res, 400, 'INVALID_ID',
          '예약 ID가 올바르지 않습니다.'
        );
      }

      // 예약 삭제: reservation이 null인 경우
      if (reservation === null) {
        await db.execute(
          `DELETE FROM mobile_reservations
           WHERE id = ? AND user_id = ?`,
          [id, user.id]
        );

        return json(res, 200, {
          success: true,
          id,
          deleted: true
        });
      }

      // 예약 생성 또는 수정
      if (
        !reservation ||
        typeof reservation !== 'object' ||
        Array.isArray(reservation) ||
        reservation.id !== id ||
        typeof reservation.routeId !== 'string' ||
        typeof reservation.routeNumber !== 'string' ||
        typeof reservation.boardingStopId !== 'string' ||
        typeof reservation.boardingStopName !== 'string' ||
        typeof reservation.alightingStopId !== 'string' ||
        typeof reservation.alightingStopName !== 'string' ||
        typeof reservation.createdAt !== 'number' ||
        !Number.isFinite(reservation.createdAt)
      ) {
        return fail(
          res, 400, 'INVALID_RESERVATION',
          '예약 데이터가 올바르지 않습니다.'
        );
      }

      const reservationJson = JSON.stringify(reservation);

      if (reservationJson.length > 100000) {
        return fail(
          res, 413, 'RESERVATION_TOO_LARGE',
          '예약 데이터가 너무 큽니다.'
        );
      }

      // 같은 예약 ID가 다른 계정에 속하면 덮어쓰지 않음
      const [existing] = await db.execute(
        `SELECT user_id
         FROM mobile_reservations
         WHERE id = ?`,
        [id]
      );

      if (
        existing.length > 0 &&
        String(existing[0].user_id) !== String(user.id)
      ) {
        return fail(
          res, 409, 'RESERVATION_CONFLICT',
          '다른 계정의 예약 ID와 충돌했습니다.'
        );
      }

      await db.execute(
        `INSERT INTO mobile_reservations
           (id, user_id, reservation_data)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           reservation_data = VALUES(reservation_data),
           updated_at = CURRENT_TIMESTAMP`,
        [id, user.id, reservationJson]
      );

      return json(res, 200, {
        success: true,
        id
      });
    }

    return fail(
      res, 405, 'METHOD_NOT_ALLOWED',
      'GET 또는 POST만 지원합니다.'
    );

  } catch (error) {
    console.error('Android 예약 동기화 오류:', error);

    return fail(
      res,
      error.status || 500,
      'MOBILE_RESERVATION_ERROR',
      error.status ? error.message : '예약 동기화 중 서버 오류가 발생했습니다.'
    );
  }
}

async function createReservation(req, res) {
  try {
    const body = await readJsonBody(req);

    const {
      startName, startLat, startLng,
      endName, endLat, endLng,
      departureTime, route
    } = body;

    if (
      typeof startName !== 'string' ||
      typeof endName !== 'string' ||
      !startName.trim() || !endName.trim() ||
      startName.length > 255 || endName.length > 255 ||
      !validLat(startLat) || !validLng(startLng) ||
      !validLat(endLat) || !validLng(endLng) ||
      !route || !Array.isArray(route.segments) ||
      !route.segments.some(s => s.type === 'BUS')
    ) {
      return fail(res, 400, 'INVALID_RESERVATION', '예약 정보가 올바르지 않습니다.');
    }

    if (
      typeof departureTime !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(departureTime) ||
      !validSearchDttm(departureTime.replace(/\D/g, ''))
    ) {
      return fail(res, 400, 'INVALID_TIME', '출발 시각이 올바르지 않습니다.');
    }

    const busSegments = route.segments.filter(s => s.type === 'BUS');
    const boardingStop = busSegments[0]?.from || null;
    const dropoffStop = busSegments.at(-1)?.to || null;

    const routeJson = JSON.stringify(route);

    if (routeJson.length > 100000) {
      return fail(res, 413, 'ROUTE_TOO_LARGE', '경로 정보가 너무 큽니다.');
    }

    const user = await requireUser(req, res);
    if (!user) return;

const userId = user.id;
    const [result] = await db.execute(
      `INSERT INTO reservations
       (user_id, start_name, start_lat, start_lng,
        end_name, end_lat, end_lng,
        boarding_stop, dropoff_stop,
        departure_time, route_data, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED')`,
      [
        userId,
        startName,
        Number(startLat),
        Number(startLng),
        endName,
        Number(endLat),
        Number(endLng),
        boardingStop,
        dropoffStop,
        departureTime.replace('T', ' ') + ':00',
        routeJson
      ]
    );

    return json(res, 201, {
      success: true,
      reservationId: result.insertId
    });

  } catch (error) {
    console.error('예약 저장 실패:', error);
    return fail(
      res,
      error.status || 500,
      'RESERVATION_ERROR',
      error.status ? error.message : '예약 저장 중 서버 오류가 발생했습니다.'
    );
  }
}
export async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  // GPS 위치 수신 및 조회
if (url.pathname === '/api/device/event') {

  console.log('[Arduino] 요청 도착');

  if (req.method !== 'POST') {
    console.warn('[Arduino 실패] 잘못된 HTTP 요청 방식');
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'POST만 지원');
  }

  const expectedKey = process.env.DEVICE_API_KEY;
  const providedKey = req.headers['x-device-key'];

  if (!expectedKey || providedKey !== expectedKey) {
    console.warn('[Arduino 실패] API 키 인증 실패');
    return fail(res, 401, 'UNAUTHORIZED', '인증 실패');
  }

  let body;

  try {
    body = await readJsonBody(req);
  } catch (error) {
    console.error('[Arduino 실패] JSON 읽기 오류:', error.message);
    return fail(res, error.status || 400, 'INVALID_JSON', error.message);
  }

  console.log("[Arduino DEBUG] Body:", JSON.stringify(body));
  const { deviceId, eventType, cardUid } = body ?? {};

  console.log('[Arduino 데이터 수신]', {
    time: new Date().toISOString(),
    deviceId,
    eventType,
    cardUid: cardUid ?? null
  });

  if (
    typeof deviceId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(deviceId) ||
    !['NFC_TAG', 'STOP_BUTTON'].includes(eventType) 
  ) {
    console.warn('[Arduino 실패] 데이터 형식 오류');
    return fail(res, 400, 'INVALID_EVENT', '데이터 형식 오류');
  }

  try {
  let userId = null;

  // NFC 카드 태그인 경우 사용자 조회
  if (eventType === 'NFC_TAG') {
    const [rows] = await db.execute(
      `SELECT user_id
       FROM nfc_cards
       WHERE card_uid = ?
       AND is_active = TRUE`,
      [cardUid]
    );

    if (rows.length > 0) {
      userId = rows[0].user_id;

      console.log('[Arduino] 사용자 식별 성공', {
        cardUid,
        userId
      });
      // NFC 자동 승차 처리 (130번 버스 시연용)
if (deviceId === 'bus_130_01' && cardUid === '0') {

  const [result] = await db.execute(
    `UPDATE mobile_reservations
     SET reservation_data = JSON_SET(
       reservation_data,
       '$.boardingStatus', 'BOARDED'
     ),
     updated_at = CURRENT_TIMESTAMP
     WHERE user_id = ?
       AND reservation_data->>'$.boardingStatus'
           IN ('PENDING', 'RESERVED')
       AND reservation_data->>'$.routeNumber'
           IN ('130', '일반:130')
       AND COALESCE(
         reservation_data->>'$.pendingPaymentLeg', '0'
       ) = '0'
       AND created_at >= NOW() - INTERVAL 1 HOUR
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId]
  );

  if (result.affectedRows > 0) {
    console.log('[NFC 승차 성공]', {
      userId,
      deviceId,
      boardingStatus: 'BOARDED'
    });
  } else {
    console.warn('[NFC 승차 실패] 유효한 예약 없음', {
      userId,
      deviceId
    });
  }
}
    } else {
      console.warn('[Arduino] 미등록 카드', cardUid);
    }
  }

  // 이벤트와 사용자 ID를 함께 저장
  await db.execute(
    `INSERT INTO device_events
     (device_id, event_type, card_uid, user_id)
     VALUES (?, ?, ?, ?)`,
    [
      deviceId,
      eventType,
      eventType === 'NFC_TAG' ? cardUid : null,
      userId
    ]
  );

  console.log('[Arduino 성공] DB 저장 완료', {
    deviceId,
    eventType,
    cardUid,
    userId
  });

  return json(res, 200, {
    success: true,
    userId
  });

} catch (error) {
  console.error('[Arduino 실패] DB 저장 오류:', error.message);
  return fail(res, 500, 'DB_ERROR', 'DB 저장 실패');
}

   
}
    if (url.pathname === '/api/driver/location') {
    return driverLocation(req, res, url);
  }

  // 버스기사 앱 전용 API
  if ([
    '/api/driver/routes',
    '/api/driver/vehicles',
    '/api/driver/route-snapshot'
  ].includes(url.pathname)) {
    return liveDriverHandler(req, res);
  }

  // 기존 로그인 API

if (url.pathname.startsWith('/api/auth/')) {
  return authHandler(req, res, url.pathname);
}

if (url.pathname.startsWith('/api/payments/')) {
  return paymentHandler(req, res, url.pathname);
}

if (url.pathname === '/api/mobile/reservations') {
  return mobileHandler(req, res);
}

if (url.pathname.startsWith('/api/')) {
    if (
  url.pathname === '/api/driver/reservations' &&
  req.method === 'GET'
) 
  {
  

  const [rows] = await db.execute(`
    SELECT
      id,
      start_name,
      end_name,
      boarding_stop,
      dropoff_stop,
      departure_time,
      status
    FROM reservations
    ORDER BY id DESC
    LIMIT 50
  `);

  return json(res, 200, { reservations: rows });
}
    const cancelMatch = url.pathname.match(
  /^\/api\/reservations\/([1-9]\d*)\/cancel$/
);

if (cancelMatch) {
  if (req.method !== 'PATCH') {
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'PATCH 요청만 지원합니다.');
  }

  const user = await requireUser(req, res);
  if (!user) return;

  const reservationId = Number(cancelMatch[1]);

  if (!Number.isSafeInteger(reservationId)) {
    return fail(res, 400, 'INVALID_ID', '예약 번호가 올바르지 않습니다.');
  }

  const [result] = await db.execute(
    `UPDATE reservations
     SET status = 'CANCELLED'
     WHERE id = ?
       AND user_id = ?
       AND status = 'RESERVED'`,
    [reservationId, user.id]
  );

  if (result.affectedRows === 0) {
    return fail(
      res,
      409,
      'CANCEL_FAILED',
      '취소 가능한 본인 예약을 찾을 수 없습니다.'
    );
  }

  return json(res, 200, {
    success: true,
    reservationId,
    status: 'CANCELLED'
  });
}

  if (url.pathname === '/api/reservations') {
     const user = await requireUser(req, res);
  if (!user) return;

  
  if (req.method === 'POST') {
    
    return createReservation(req, res);
  }

  if (req.method === 'GET') {
    const [rows] = await db.execute(
      `SELECT id, start_name, end_name,
        departure_time, status, created_at, route_data
 FROM reservations
 WHERE user_id = ?
 ORDER BY id DESC`,
      [user.id]
    );

    return json(res, 200, {
      reservations: rows
    });
  }

  return fail(
    res, 405, 'METHOD_NOT_ALLOWED',
    'GET 또는 POST만 지원합니다.'
  );
}

  if (req.method !== 'GET') {
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'GET 요청만 지원합니다.');
  }
    if (!key) return fail(res,503,'KEY_MISSING','서버에 TMAP_API_KEY를 설정해 주세요.');
    try {
      if (url.pathname === '/api/routes') {
        const user = await requireUser(req, res);
        if (!user) return;
        const p = url.searchParams;
        if (!validLat(p.get('startLat')) || !validLng(p.get('startLng')) || !validLat(p.get('endLat')) || !validLng(p.get('endLng'))) return fail(res,400,'INVALID_COORDINATES','올바른 위도와 경도를 입력해 주세요.');
        const searchDttm = p.get('searchDttm');
        if (searchDttm && !validSearchDttm(searchDttm)) return fail(res,400,'INVALID_DEPARTURE_TIME','출발 시각은 YYYYMMDDHHmm 형식으로 입력해 주세요.');
        const body = {startX:p.get('startLng'),startY:p.get('startLat'),endX:p.get('endLng'),endY:p.get('endLat'),count:10,lang:0,format:'json'};
        if (searchDttm) body.searchDttm = searchDttm;
        const data = await upstream('https://apis.openapi.sk.com/transit/routes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        return json(res,200,{routes:parseRoutes(data)});
      }
      return fail(res,404,'NOT_FOUND','API를 찾을 수 없습니다.');
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') return fail(res,504,'UPSTREAM_TIMEOUT','TMAP 응답 시간이 초과됐습니다. 다시 시도해 주세요.');
      return fail(res,error.status || 502,'UPSTREAM_ERROR',error.message || '외부 API 연결에 실패했습니다.',error.upstreamStatus ? {upstreamStatus:error.upstreamStatus} : {});
    }
  }
  const files =  {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/auth-client.js': 'auth-client.js',
  '/destination.js': 'destination.js',
  '/style.css': 'style.css',
  '/driver.html': 'driver.html'
};
  if (req.method !== 'GET' || !files[url.pathname]) return fail(res,404,'NOT_FOUND','페이지를 찾을 수 없습니다.');
  const name = files[url.pathname];
  const mime = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
  const content = await readFile(path.join(root,'public',name));
  res.writeHead(200,{'Content-Type':`${mime}; charset=utf-8`,'Cache-Control':'no-store'}); res.end(content);
}
if (process.env.NODE_ENV !== 'test') {
  const server = http.createServer((req, res) => {
    handler(req, res).catch(error => {
      console.error('서버 오류:', error);
      fail(res, 500, 'SERVER_ERROR', '서버 오류가 발생했습니다.');
    });
  });

  const wss = new WebSocketServer({
    server,
    path: '/ws'
  });

  wss.on('connection', ws => {
    console.log('WebSocket 클라이언트 연결');

    ws.send(JSON.stringify({
      type: 'connected',
      message: 'WebSocket 연결 성공'
    }));

    ws.on('message', data => {
      console.log('WebSocket 메시지 수신:', data.toString());
    });

    ws.on('close', () => {
      console.log('WebSocket 클라이언트 연결 종료');
    });
  });

  const port = Number(process.env.PORT) || 3000;

  server.listen(port, () => {
    console.log(`HTTP 서버: http://localhost:${port}`);
    console.log(`WebSocket 서버: ws://localhost:${port}/ws`);
  });
}
