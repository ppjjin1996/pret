// 배포 설정 — GAS 웹 앱을 배포한 뒤 받은 URL을 SIGNAL_URL에 넣으세요.
window.APP_CONFIG = {
  // 예: "https://script.google.com/macros/s/AKfycb.../exec"
  // 비워 두면 같은 주소의 /api 를 사용합니다 (로컬 테스트용 mock_server.py).
  SIGNAL_URL: "https://script.google.com/macros/s/AKfycbxSFS1Rxrz_Y1kVTu54v_PaBuPQJObyU2siYZnUJC1nxNBUrvgVTIg7PxSxHrGVDXik/exec",

  iceServers: [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
    // 회사망·LTE 등에서 연결이 안 되면 TURN 서버를 추가하세요:
    // { urls: "turn:turn.example.com:3478", username: "user", credential: "pass" },
  ],

  // 폴링 간격(ms). 너무 짧으면 GAS 실행 한도에 걸릴 수 있습니다.
  presenterPollMs: 2000,
  viewerPollMs: 1500,

  // 화면 공유 화질. 같은 회의실(같은 네트워크) 기준 8Mbps.
  // 인터넷 너머 시청자가 많다면 2_500_000 정도로 낮추세요.
  screenMaxBitrate: 8_000_000,
  // 화면 공유 코덱. VP9가 글자에 가장 선명함.
  // 발표자 화면의 시청자 목록에 "CPU 제한"이 보이면 "H264"로 바꾸세요.
  preferredCodec: "VP9",
};
