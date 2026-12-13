// UI strings. English is the default; Korean is picked in the Quick Menu or with ?lang=ko.

const strings = {
  en: {
    canvasLabel: 'Black hole simulation',
    cannotRun: 'Cannot run',
    close: 'Close',
    background: 'Background',
    prevBackground: 'Previous background ([)',
    nextBackground: 'Next background (])',
    quality: 'Quality',
    view: 'View',
    hover: 'Hover',
    follow: 'Follow Pointer',
    blackHoles: 'Black holes',
    single: 'Single',
    threeBody: 'Three-Body',
    threeBodyHelp: 'Black holes pull on each other, merge and new ones come in. Drag a hole to fling it (T: 1, 2, 3 holes)',
    sceneView: 'Background',
    viewSky: '360°',
    viewSkyHelp: 'The 360-degree sky around the holes; it turns as the view does (V)',
    viewFixed: 'Fixed',
    viewFixedHelp: 'The photo fixed flat behind the holes, turned to fill the screen (V)',
    followHelp: 'The black hole follows the mouse (or your finger) and the viewing angle changes with its position (F)',
    manual: 'Manual',
    angleLock: 'Lock Angle',
    hoverSpeed: 'Hover speed',
    brightness: 'Brightness',
    display: 'Display',
    fps: 'FPS',
    fpsHelp: 'Frame rate readout (Tab)',
    photoInfo: 'Photo Info',
    photoInfoHelp: 'Title and credit of the background photo (I)',
    sound: 'Sound',
    gas: 'Gas',
    gasHelp: 'Gas torn off the disks by close passes and mergers, as tens of thousands of fine particles (G)',
    soundHelp: 'How the three holes\' gravity changes at the middle of the screen, as a deep-sea voice: the faster it changes, the louder and higher; steady gravity is silent (S)',
    language: 'Language',
    keys:
      'Drag to rotate · Scroll/pinch to zoom · ←↑↓→ move the hole · [ ] background · Space pause · A hover · F follow pointer · C center · Tab FPS · I photo info · T holes 1/2/3 · V 360°/fixed · S sound · G gas · Esc menu',
    touchKeys: 'Drag to rotate · Pinch to zoom · Tap to open this menu',
    paused: 'paused',
    loading: 'Loading background… {label}',
    downloading: 'Downloading {label}{share}',
    resizing: 'Resizing {label}…',
    downloadFailed: 'Could not load {label}',
    fallback: 'Could not load {label}; showing {fallback} instead',
    firstDownload: 'Downloads {size} once',
    noWebGPU: 'This browser does not support WebGPU. Open it in Chrome 113+, Edge, or Safari 26+.',
    noWebGPUFirefox:
      'Firefox has WebGPU turned off here (Firefox turns it on only for some systems so far). Open about:config, set dom.webgpu.enabled to true and reload, or use Chrome, Edge or Safari 26+.',
    noAdapter: 'No WebGPU adapter was found.',
    deviceLost: 'The GPU device was lost: {message}',
    shaderError: 'WGSL compile error:',
    telescope: { general: 'General', webb: 'Webb', hubble: 'Hubble', roman: 'Roman' },
  },
  ko: {
    canvasLabel: '블랙홀 시뮬레이션',
    cannotRun: '실행할 수 없습니다',
    close: '닫기',
    background: '배경',
    prevBackground: '이전 배경 ([)',
    nextBackground: '다음 배경 (])',
    quality: '계산량',
    view: '시점',
    hover: '호버',
    follow: '마우스 따라가기',
    blackHoles: '블랙홀',
    single: '하나',
    threeBody: '삼체',
    threeBodyHelp: '블랙홀끼리 서로 끌어당기고, 합쳐지면 새 블랙홀이 들어옵니다. 블랙홀을 끌어서 던질 수 있어요 (T: 1, 2, 3개)',
    sceneView: '배경',
    viewSky: '360°',
    viewSkyHelp: '블랙홀을 둘러싼 360도 하늘. 시점을 돌리면 하늘이 돌아갑니다 (V)',
    viewFixed: '고정',
    viewFixedHelp: '사진을 블랙홀 뒤에 평평하게 고정하고, 화면을 가득 채우도록 돌려 놓습니다 (V)',
    followHelp: '블랙홀이 마우스(손가락)를 따라오고, 위치에 따라 보는 각도가 바뀝니다 (F)',
    manual: '수동 조작',
    angleLock: '시야각 고정',
    hoverSpeed: '호버 속도',
    brightness: '밝기',
    display: '표시',
    fps: 'FPS',
    fpsHelp: '프레임 속도 표시 (Tab)',
    photoInfo: '사진 정보',
    photoInfoHelp: '배경 사진의 제목과 크레딧 (I)',
    sound: '소리',
    gas: '가스',
    gasHelp: '가까이 스치거나 합쳐질 때 원반에서 뜯겨 나가는 가스를 수만 개의 작은 입자로 보여줍니다 (G)',
    soundHelp: '화면 가운데에서 블랙홀 세 개의 중력이 변하는 모습을 심해 같은 소리로 들려줍니다. 빨리 변할수록 크고 높게, 변하지 않으면 조용합니다 (S)',
    language: '언어',
    keys:
      '드래그 시점 회전 · 스크롤/핀치 확대 · ←↑↓→ 블랙홀 이동 · [ ] 배경 · Space 일시정지 · A 호버 · F 마우스 따라가기 · C 가운데로 · Tab FPS · I 사진 정보 · T 블랙홀 1/2/3개 · V 360°/고정 · S 소리 · G 가스 · Esc 메뉴',
    touchKeys: '드래그 시점 회전 · 두 손가락 오므리기/벌리기 확대·축소 · 탭하면 이 메뉴',
    paused: '일시정지',
    loading: '배경 불러오는 중… {label}',
    downloading: '원본 받는 중… {label}{share}',
    resizing: '크기 맞추는 중… {label}',
    downloadFailed: '{label}을(를) 불러오지 못했습니다',
    fallback: '{label}을(를) 불러오지 못해 {fallback}을(를) 대신 보여줍니다',
    firstDownload: '처음 한 번 {size} 받기',
    noWebGPU: '이 브라우저는 WebGPU를 지원하지 않습니다. Chrome 113 이상, Edge, Safari 26 이상에서 열어 주세요.',
    noWebGPUFirefox:
      '이 Firefox에서는 WebGPU가 꺼져 있습니다 (Firefox는 아직 일부 환경에서만 켜 둡니다). about:config에서 dom.webgpu.enabled를 true로 바꾸고 새로고침하거나, Chrome·Edge·Safari 26 이상에서 열어 주세요.',
    noAdapter: 'WebGPU 어댑터를 찾지 못했습니다.',
    deviceLost: 'GPU 장치가 사라졌습니다: {message}',
    shaderError: 'WGSL 컴파일 오류:',
    telescope: { general: 'General', webb: 'Webb', hubble: 'Hubble', roman: 'Roman' },
  },
};

export const languages = ['en', 'ko'];
let current = 'en';

export function setLanguage(language) {
  current = strings[language] ? language : 'en';
  document.documentElement.lang = current;
}

export function language() {
  return current;
}

export function t(key, vars) {
  const value = strings[current][key] ?? strings.en[key] ?? key;
  if (!vars || typeof value !== 'string') return value;
  return value.replace(/\{(\w+)\}/g, (_, name) => (vars[name] ?? ''));
}

// Fills every [data-i18n] text, [data-i18n-title] tooltip and [data-i18n-label] aria-label in the page.
export function translatePage(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of root.querySelectorAll('[data-i18n-label]')) el.setAttribute('aria-label', t(el.dataset.i18nLabel));
}
