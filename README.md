# DiveColor · SCUBA HOLIC 수중 색 보정

수중 사진과 영상의 푸르스름·초록빛 물을 걷어내고 자연스러운 색을 되살리는 **무료 웹앱**입니다.
설치 없이 아이폰 Safari·안드로이드 Chrome·PC 브라우저에서 바로 쓰고, 홈 화면에 추가하면 앱처럼 열립니다.

- 🌐 **바로 쓰기**: https://myounguk.github.io/divecolor/
- 💸 **무료 · 워터마크 없음** (원하면 `SCUBA HOLIC` 워터마크를 켤 수 있음)
- 🔒 **기기 안에서만 처리** — 사진·영상이 서버로 전송되지 않습니다. 파일을 올리는 곳이 아예 없습니다.
- 📱 **모바일 우선** — 큰 터치 버튼(44px+), 아이폰 노치·홈바 안전 영역, 세로 영상 대응

## 기능

| 기능 | 내용 |
| --- | --- |
| 수중 색 보정 엔진 | WebGL 프래그먼트 셰이더로 GPU 실시간 처리 (사진·영상 60fps). WebGL이 없으면 Canvas2D로 자동 대체 |
| 자동 분석 | 사진·영상을 불러오면 프레임 히스토그램(채널별 5~95 백분위, 어두운 픽셀의 물빛)을 분석해 채널 게인·강도를 자동 산출 |
| 프리셋 | 🌊 자동 보정 · **🤿 고프로 Dive (v9)** · 🏖️ 얕은 물(0~10m) · 🤿 깊은 물(10~30m) · 🌿 초록 물(제주·탁한 물) · ✨ 원본 |
| 미세 조절 | 전체 강도, 붉은빛 복원, 초록/마젠타 밸런스, 파란빛 조절, 대비, 선명도(안개 제거), 채도 |
| 전후 비교 | 드래그 가능한 세로 분할선(원본 ↔ 보정), `보정 결과만`, `길게 눌러 원본` |
| 워터마크 | 기본 없음. `SCUBA HOLIC` 또는 원하는 문구(최대 20자)를 오른쪽 아래에 표시 |
| 사진 내보내기 | 원본 해상도 그대로(최대 4096px) JPG 저장 + 사진첩 저장/공유(`navigator.share`) |
| 영상 내보내기 (v7) | 프레임을 하나씩 디코딩→보정→`VideoEncoder`(H.264)로 넣고 자체 호스팅 `mp4-muxer`로 묶어 **끊김·드롭 없는 MP4** 저장. 진행률·취소·저장·공유. `VideoEncoder`를 못 쓰는 브라우저만 `canvas.captureStream` + `MediaRecorder`로 자동 대체 |
| 아이폰 .MOV 바로 열기 (v6) | iOS Safari에서 `<video src="blob:…">`가 막히거나 멈추는 `video/quicktime`(.MOV) 파일을, 저장소에 내장한 MP4Box.js로 디먹싱하고 브라우저 **WebCodecs(`VideoDecoder`)** 로 직접 디코딩해 바로 보정·재생·내보내기 |
| 상단 상태·오류 배너 (v6) | 영상 로딩 진행·변환·오류 메시지를 미리보기 카드 안, 버튼 바로 아래에 크게 표시 (스크롤 없이 바로 보임) |
| 샘플 체험 | 수중 산호·다이버 테스트 장면이 내장돼 있어 파일 없이 바로 체험 가능 |

### 보정 수식 요약 (셰이더 · v5)

1. **안개 제거(디헤이즈) 먼저** — 가장 어두운 4% 픽셀에서 추정한 물빛 베일(안개색)을 빼고 재정규화합니다 (`u_haze × dehaze × strength`).
2. **채널 게인 복원** — 빼낸 뒤의 95 백분위수를 기준으로 R를 가장 크게, G·B는 조금만 올려 채널별 게인을 강도만큼 적용합니다 (`pow(u_gains, strength)`).
3. **초록/마젠타 틴트** — `tint > 0`(마젠타)은 **초록이 파랑보다 우세한 픽셀에만 강하게**(`G − B` 게이트) 적용하고, 그런 픽셀에서는 파랑을 조금 되살려 초록 물을 파란-청록 쪽으로 돌립니다. 푸른 물(G < B)에는 약하게만 작용해 보라·자홍빛이 끼지 않습니다.
4. **파란빛 조절** — 파랑 과잉분을 누르거나(양수) 더합니다(음수).
5. **붉은빛 재구성** — 잃어버린 빨강을 초록·파랑의 균형과 밝기로부터 되살립니다. 어두운 바위·산호·물고기(`G > B`, 중간 밝기)는 따뜻한 갈색(약 1.45×G)으로, 밝은 물은 중성-서늘한 물빛(밝을수록 0.42→0.94×G)으로 채웁니다. 원래 빨강이 남아 있는 픽셀은 그대로 두고(`max(c.r, targetR)`), `redBoost`만큼 섞습니다.
6. **대비·채도·소프트 클립** — 중간톤 기준 S커브 대비, 채도, 0.86 이상 하이라이트는 지수 소프트 클립으로 날아가지 않게 보호합니다.
7. **마젠타 가드** — 밝은 청블루 물(`B − R` 크고 휘도 높음)에서는 빨강을 `max(G,B)×0.97` 이하로 묶고 파랑 ≥ 빨강×1.03을 유지해, 어떤 설정에서도 물이 보라로 흐르지 않습니다.

### 🤿 고프로 Dive 프리셋 (v9 · `mode 1`)

GoPro Quik `Dive` 필터의 느낌을 목표로 만든 별도 픽셀 파이프라인입니다(WebGL 셰이더의 `u_mode` 분기와 Canvas2D `processRGBAGoPro()`가 같은 수식). 사진 미리보기·사진 저장·영상 프레임(MP4/Canvas) 내보내기가 모두 같은 함수를 거칩니다.

v8은 0:17의 **파란 물**(`B>G`)만 기준으로 튜닝돼 0:00의 **밝은 청록·에메랄드 수면**(`G≥B`, 고휘도)을 물로 잡지 못해 상단 물이 연두·미색으로 날아가고 바위가 밝은 올리브빛으로 떴습니다. v9는 물 마스크와 색 매핑을 다시 설계했습니다.

1. **물 마스크(`waterW`) — `B>G` 조건 폐기** — ①휘도(`Y`)가 있고 저적색(`(G+B)/2 − R`)이 큰 픽셀(청록 `G≥B` 물 포함), 또는 ②아주 밝은 수면·역광(`Y 0.58~0.78`), 두 경로의 최댓값입니다. 여기에 4탭 로컬 디테일 게이트(이웃 4점과의 상대 휘도차)를 곱해, 물처럼 매끈한 영역만 물로 보고 햇빛 받은 리프·조류 끝의 밝은 청록 무늬는 피사체로 남깁니다.
2. **물 → 사파이어 그라데이션 (휘도 구동)** — 물 픽셀은 `B`를 휘도에 따라 255까지 끌어올리고(`targetB = 0.42 + 0.58·smoothstep(0.14,0.56,Y)`), `G`는 ×0.95로만 정리하고, `R`은 `B × 0.15·exp((Y−0.55)·4.3)`(어두운 물 0.03 → 수면 역광 0.86)로 다시 씁니다. 결과는 GoPro `Dive` 실측 곡선과 거의 일치합니다: Y 0.55 물 `(39,159,249)`, Y 0.65 `(60,187,254)`, Y 0.75 `(100,212,255)`.
3. **피사체 — 2차 블랙 크러시 + 차가운 리프 비율** — `Yt = 1.92·Y^2.43` (contrast 1.26 기준)로 암부를 묵직하게 내리고, 햇빛 받은 리프 하이라이트는 0.42 소프트 니(최대 0.56)로 묶어 밝아지지 않게 합니다. 출력 비율을 `R/G = 0.42→0.82`, `B/G = 1.25→1.08`(밝을수록)로 조합해 분홍·올리브 없이 GoPro 같은 짙은 회색-갈색 리프를 만듭니다.
4. **산호·갈조류에만 은은한 러스트** — 원본에서 붉은기가 살아남은 픽셀(`R/G` 0.48→0.80, 그리고 `Y < 0.42~0.62`로 어두운 부분)에만 `R/G → 1.30`, `B/G → 0.86`으로 오렌지-러스트를 복원합니다(`redBoost`로 세기 조절). 밝은 수면·리프 하이라이트에는 러스트가 묻지 않습니다.
5. **마무리** — `saturation(1.22 × dehaze 보정)`을 휘도 기준으로 적용하고 0.86 이상은 소프트 클립. 슬라이더(전체 강도·붉은빛 복원·대비·채도·파란빛 조절·초록/마젠타·선명도)도 그대로 동작합니다.

프리셋 값: `strength 1.00 · redBoost 1.10 · blueSuppress −0.15 · contrast 1.26 · saturation 1.22 · dehaze 0.50 · haze [0.03, 0.10, 0.15]`.

## 파일 구성

```
index.html          화면 구조 (외부 라이브러리 없음)
style.css           딥씨 다크 테마 스타일
app.js              WebGL 셰이더 · Canvas2D 대체 · 분석 · UI · 내보내기 (v9: 🤿 고프로 Dive `mode 1`)
webcodecs-video.js  MP4Box.js + WebCodecs(VideoDecoder) 직접 디코딩 어댑터 (v6) + 프레임 순차 디코딩(iterateFrames, v7)
vendor/mp4box.all.min.js  GPAC MP4Box.js 0.5.4 (자체 호스팅, BSD-3, LICENSE-mp4box.txt)
vendor/mp4-muxer.min.js  mp4-muxer 5.2.2 브라우저 번들 (자체 호스팅, MIT, LICENSE-mp4-muxer.txt)
manifest.json       PWA 매니페스트
sw.js               서비스 워커 v9 — fetch 가로채기 없음, 캐시·자기 등록 정리만 (divecolor-v9)
icon-192.png        192px 아이콘
icon-512.png        512px 아이콘 (maskable 겸용)
apple-touch-icon.png 180px 홈 화면 아이콘
```

## 사용 팁

- **사진**: `사진·영상 가져오기` → 프리셋 선택 → 필요하면 `보정 조절`을 펼쳐 미세 조정 → `고화질 사진 저장` 또는 `사진첩에 저장 / 공유` (아이폰 공유 시트에서 "이미지 저장").
- **영상**: 불러오면 자동 분석 후 재생 버튼으로 미리 확인 → `영상 보정 내보내기`. v7부터는 프레임을 하나씩 디코딩해 바로 인코딩하므로 실시간 재생 속도에 묶이지 않고, 중간에 끊기거나 프레임이 빠지지 않습니다(`취소`로 언제든 중단 가능).
  - 60초가 넘는 영상은 모바일 Safari에서 불안정할 수 있어, 화면에 안내 문구가 뜹니다. 짧게 나누어 내보내는 편이 안전합니다.
- **초록 물 프리셋**: 제주·탁한 물처럼 초록빛이 강한 사진에서 마젠타를 더해 초록을 걷어냅니다. v5부터는 초록이 파랑보다 우세한 픽셀에만 틴트가 강하게 걸려 푸른 사진에 써도 보라로 기울지 않습니다.
- **홈 화면에 추가**(아이폰 Safari): 공유 → 홈 화면에 추가. 앱처럼 전체 화면으로 열립니다. (v6부터는 iOS의 `blob:` 미디어 로딩을 막지 않도록 오프라인용 서비스 워커를 쓰지 않습니다.)

## 개발 메모

- 외부 런타임 의존성 0 — 모든 코드가 이 저장소 안에 있습니다. MP4Box.js(`vendor/mp4box.all.min.js`, 0.5.4, BSD-3)와 mp4-muxer(`vendor/mp4-muxer.min.js`, 5.2.2, MIT)도 저장소에 넣어 런타임에는 외부 CDN을 부르지 않습니다.
- **서비스 워커 v6** — iOS Safari에서는 활성 서비스 워커의 `fetch` 핸들러가 `blob:` 미디어 로딩(WebKit/AVFoundation)을 방해할 수 있어, v6부터는 `fetch` 이벤트 리스너를 아예 두지 않습니다. 앱은 이전에 등록된 서비스 워커를 모두 해제(`getRegistrations → unregister`)하고 다시 등록하지 않으며, `sw.js`는 활성화될 때 오래된 캐시를 지우고 스스로 등록 해제합니다(`CACHE_NAME = divecolor-v6`). 오프라인 동작이 필요해지면 별도 전략이 필요합니다.
- **아이폰 Safari 영상 대응 (v6)**: 미리보기용 `<video>`는 `display:none`이 아닌 작은 고정 레이어(16×16, `opacity:0.02`, `z-index:0`, 왼쪽 위 모서리)로 DOM(`body`)에 붙여 둡니다. 연결되지 않았거나 화면 밖으로 밀린(`z-index:-1`)·거의 안 보이는(`opacity:0.001`) `<video>`는 iOS 17/18 WebKit의 절전/가시성 휴리스틱이 로딩·디코딩을 멈출 수 있어, 화면에 실제로 보이는 상태를 유지합니다. `muted`·`playsinline`·`webkit-playsinline`은 `src` 지정 전에 설정하고, `v.src`·`v.load()` 직후 파일 선택 제스처 안에서 바로 소리 없는 `play()`를 호출해 iOS가 `blob:`을 실제로 읽도록 밉니다(이 재생은 버튼을 ⏸로 바꾸지 않음). 메타데이터는 `loadedmetadata`·`loadeddata`·`canplay`·`resize`·`durationchange`에서 받고, `videoWidth`가 아직 0이면 최대 2초 더 기다립니다. 워밍업이 끝나면 자동으로 일시정지·0초로 되돌리고 자동 분석을 실행합니다.
  - **단계별 대체 로딩**: ① 처음에는 파일 선택기가 준 파일의 `blob:` URL로 바로 시도합니다. ② `video/quicktime`(`.MOV`)이면 **3초** 안에 메타데이터가 안 오거나 `error`가 나면 곧바로 **MP4Box.js + WebCodecs 직접 디코딩**(`webcodecs-video.js`)으로 넘어갑니다. WebCodecs를 쓸 수 없는 브라우저에서는 예전처럼 `arrayBuffer()`로 다시 읽어 MIME을 `video/mp4`로 강제한 Blob으로 재시도합니다(다른 형식은 3.5초). ③ 그래도 안 되고 30MB 이하이면 `FileReader.readAsDataURL()`의 `data:` URL(`data:video/mp4;`)로 한 번 더 시도합니다. ④ WebCodecs 폴백 중에는 상단 배너에 `아이폰 영상(.MOV)을 직접 디코딩해 불러오는 중…`이 표시되고, **15초**가 지나도 안 되면 `영상을 불러오지 못했어요 (형식, rs=readyState, ns=networkState, N.NMB)` 오류를 배너에 보여 주고 대기를 끝냅니다.
  - **WebCodecs 직접 디코딩(`webcodecs-video.js`)**: `file.arrayBuffer()` → MP4Box.js로 트랙·샘플 추출 → `codec`(`avc1…`/`hvc1…`/`hev1…`)·`avcC`/`hvcC` 설명 바이트·회전 행렬(tkhd matrix) 확인 → `VideoDecoder.isConfigSupported()` → `VideoDecoder`로 키프레임 단위 시크·실시간 재생 디코딩. 디코딩한 `VideoFrame`은 즉시 재사용 2D 캔버스에 그려 `frameSource`로 노출하므로 WebGL `texImage2D`, Canvas2D `drawImage`, 프레임 분석, 프리셋·슬라이더, 재생/일시정지/시크바, 영상 내보내기(`iterateFrames` → `VideoEncoder` + `mp4-muxer`)가 기존 경로 그대로 동작합니다. `VideoFrame.close()`를 바로 호출해 iOS 메모리 누수를 막습니다. 지원하지 않는 코덱(예: 데스크톱 Chromium의 HEVC)은 상단 배너에 `이 영상의 코덱(…)은 이 브라우저에서 직접 디코딩을 지원하지 않아요`라고 안내합니다.
  - **프레임별 오프라인 내보내기 (v7)**: `exportVideoWithEncoder()`가 `VideoEncoder.isConfigSupported()`로 H.264 설정(`avc1.4d002a` → `avc1.42001f` → `avc1.42E01E` → `avc1.640028`, `hardwareAcceleration: 'prefer-hardware'` 실패 시 `'no-preference'`)을 찾고, `mp4-muxer`의 `Muxer`(`fastStart: 'in-memory'`)에 청크를 넣습니다. WebCodecs `.MOV` 엔진은 `WCVideo.iterateFrames()`가 전용 `VideoDecoder`로 모든 샘플을 프레젠테이션 순서(cts 정렬, 시작 시각 0 정규화)로 디코딩해 `frameSource` 캔버스에 그리고, `<video>` 엔진은 `currentTime`을 30fps 간격(`0, 1/30, 2/30 …`)으로 이동하며 `seeked`를 기다립니다. 매 프레임 WebGL/Canvas2D 보정・워터마크를 거쳐 `new VideoFrame(exportCanvas, { timestamp, duration })`로 인코딩(`keyFrame: index % 30 === 0`, `encodeQueueSize > 4`면 대기, 디코더도 12샘플 lookahead로 메모리 제한)하므로 실시간 `captureStream`에서 생기던 iPhone 프레임 드롭·끊김이 없습니다. 결과는 `video/mp4`(H.264) Blob입니다.
  - **알려진 제약**: WebCodecs 폴백 경로에서는 `<video>` 요소가 없어 WebAudio로 소리를 붙일 수 없으므로 미리보기·내보내기가 **무음**입니다(화면 보정은 동일). v7 오프라인 `VideoEncoder` 내보내기도 영상 트랙만 담은 **무음 MP4**를 만듭니다(오디오는 mux하지 않음). `VideoEncoder`/`mp4-muxer`가 없거나 H.264 설정이 하나도 지원되지 않을 때만 기존 `MediaRecorder` 경로(재생 시간만큼 걸리고 오디오 포함 가능)로 자동 대체합니다. MP4Box.js는 AAC `wave` 원자 등에서 콘솔에 `[BoxParser]` 경고를 한 줄 남길 수 있으나 동작에는 영향이 없습니다. `?wc=1` 쿼리로 `<video>` 경로를 건너뛰고 WebCodecs 디코딩을 강제해 테스트할 수 있습니다.
  - 재생 버튼을 누르면 사용자 제스처 안에서 음소거를 해제해 재생하고, `NotAllowedError`가 나면 음소거 상태로 재시도합니다. 대체 경로(MediaRecorder)로 내보낼 때는 음소거를 해제해 WebAudio로 소리를 실어 보내고(오디오 트랙이 없거나 iOS가 막으면 무음으로 내보냄), `loop()`은 `!paused || seeking || needsRedraw`일 때마다 텍스처를 갱신합니다.
- 사진은 `createImageBitmap(..., {imageOrientation:'from-image'})`로 디코딩해 아이폰 세로 사진의 EXIF 회전을 반영합니다.
- 영상 출력 형식: v7부터는 `VideoEncoder`(H.264) + `mp4-muxer`로 **MP4(`video/mp4`, ftyp, 30fps, H.264)** 를 기본 출력합니다. `VideoEncoder`를 쓸 수 없을 때의 `MediaRecorder` 대체 경로는 iOS/Safari에서 `video/mp4`, Chrome·Android·Firefox에서 `video/webm`(VP9/Opus)을 우선 선택하고, 안 되면 지원되는 형식으로 자동 대체합니다.
- 내보낸 WebM(MediaRecorder 산출물)은 컨테이너에 길이(Duration) 메타데이터가 없는 경우가 있지만, 재생·탐색·디코딩에는 문제가 없습니다. v7 `mp4-muxer` MP4에는 길이와 fastStart(moov 앞쪽 배치)가 기록됩니다.

© SCUBA HOLIC 제주 · 스쿠버홀릭 제주점
