# 파편 (SHARDS) — 전용 멀티플레이 서버

서버 권한형(server-authoritative) 실시간 협동 멀티플레이 서버입니다.
게임 시뮬레이션(`../shared/sim.mjs`)을 서버에서 30Hz로 실행하고,
클라이언트에는 초당 약 15회 상태 스냅샷을 WebSocket으로 전송합니다.
정적 파일 서빙도 겸하므로 이 프로세스 하나로 게임 전체가 동작합니다.

## 실행

```bash
cd shards/server
npm install
node server.js          # http://localhost:3000 에서 플레이
PORT=8080 node server.js  # 포트 변경
```

브라우저에서 `http://localhost:3000` 접속 → **방 만들기** → 표시된 방 코드를
친구에게 공유 → 친구는 **참가**에 코드 입력. 최대 4인 협동.

## 구조

```
shards/
  index.html        클라이언트 (솔로 + 멀티 겸용)
  shared/sim.mjs    게임 시뮬레이션 — 서버(Node)와 브라우저(솔로 모드)가 동일 코드 사용
  server/server.js  전용 서버 — HTTP 정적 서빙 + WebSocket 룸/시뮬레이션
```

- **서버 권한형**: 적 AI·충돌·스폰·레벨업·아이템 판정은 모두 서버에서 계산.
  클라이언트는 입력(이동 벡터·발사·재장전)만 20Hz로 전송합니다.
- **클라이언트**: 스냅샷 사이를 보간(interpolation)해 렌더링하고,
  자기 기체는 로컬 예측(prediction) 후 서버 위치로 부드럽게 보정합니다.
- **협동 규칙**: 팀 공유 XP·팀 레벨(레벨업 시 각자 강화 선택, 게임 중단 없음,
  12초 후 자동 선택), 쓰러지면 15초 안에 아군이 근접해 2.5초 부활,
  전멸 시 게임 오버. 인원수에 비례해 적 체력·스폰 밀도 상승.

## 배포

Node 18+ 가 도는 곳이면 어디든 됩니다 (Render / Fly.io / Railway / VPS 등).

- 클라이언트는 자신이 서빙된 origin으로 WebSocket을 연결하므로, 이 서버로
  게임을 서빙하면 별도 설정이 필요 없습니다.
- GitHub Pages 등 다른 곳에서 서빙되는 클라이언트로 접속하려면 URL 파라미터로
  서버를 지정하세요: `https://.../shards/?server=wss://your-server.example.com`
  (HTTPS 페이지에서는 `wss://` 필수 — TLS가 있는 호스팅을 쓰거나 리버스 프록시를 두세요.)

## 프로토콜 (JSON over WebSocket)

| 방향 | 메시지 | 내용 |
|------|--------|------|
| C→S | `create` / `join` | 방 생성·참가 (`name`, `code`) |
| C→S | `start` / `again` | 호스트만: 게임 시작·재시작 |
| C→S | `input` | `{mx,my,fire,reload}` 이동·발사 입력 (20Hz) |
| C→S | `pick` | 강화 선택 `{i}` |
| S→C | `lobby` | 로비 인원 변동 |
| S→C | `begin` | 게임 시작 (플레이어 명단) |
| S→C | `snap` | 상태 스냅샷 + 이벤트 (~15Hz) |
| S→C | `over` | 게임 오버 (기록) |
