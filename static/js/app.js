/* =========================================================
   Exoplanet Physics & Machine Learning Research Workbench
   ========================================================= */

const API = {
  status:         '/api/status',
  diagnose:       '/api/diagnose',
  refresh:        '/api/refresh',
  refreshProgress:'/api/refresh/progress',
  lookupTIC:      '/api/lookup_tic',
  history:        '/api/history',
  historyClear:   '/api/history/clear',
  historyDownload:'/api/history/download',
  predict:        '/api/predict',
  predictCSV:     '/api/predict_csv',
  downloadReport: '/api/download-report',
  share:          '/api/share'
};

/* ---------- Strict sequential workflow state ---------- */
const WORKFLOW_DATA_REVIEW_KEY = 'exoplanet_workflow_data_reviewed_signature_v1';
const WORKFLOW_REVIEW_KEY = 'exoplanet_workflow_reviewed_report_v1';
const WORKFLOW_STATE = {
  dataReady: false,
  dataReviewed: false,
  dataSignature: null,
  analysisComplete: false,
  resultsReviewed: false,
  currentReportId: null
};
let _restoringLatestReport = false;
let _historyRows = [];
let _studioSelectionToken = 0;

function validReportId(value){
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value);
}

function workflowPermission(pageName){
  // During first-run onboarding and while the guided tour is open, users may explore
  // every section. Sequential locking begins only after the tutorial is completed/skipped.
  if(!_tutorialCompleted || _tourActive) return true;
  if(pageName === 'archive') return true;
  if(pageName === 'analysis') return WORKFLOW_STATE.dataReady && WORKFLOW_STATE.dataReviewed;
  if(pageName === 'results') return WORKFLOW_STATE.dataReady && WORKFLOW_STATE.dataReviewed && WORKFLOW_STATE.analysisComplete;
  if(pageName === 'studio') return WORKFLOW_STATE.dataReady && WORKFLOW_STATE.dataReviewed && WORKFLOW_STATE.analysisComplete && WORKFLOW_STATE.resultsReviewed && getAnalyzedPlanetRows().length > 0;
  return false;
}

function workflowLockMessage(pageName){
  if(pageName === 'analysis') return 'Tahap input terkunci. Pastikan snapshot dan model siap, tinjau statistik serta metode pada tahap 1, lalu tandai tahap tersebut selesai.';
  if(pageName === 'results') return 'Tahap hasil terkunci. Jalankan setidaknya satu analisis kandidat yang berhasil pada tahap 2.';
  if(pageName === 'studio') return 'Tahap 3D terkunci. Buka dan tinjau hasil analisis terlebih dahulu, lalu pilih objek dari daftar hasil yang sudah dianalisis.';
  return 'Tahap ini belum tersedia.';
}

function updateWorkflowLocks(){
  const currentReportId = WORKFLOW_STATE.currentReportId;
  const permissions = {
    archive: true,
    analysis: workflowPermission('analysis'),
    results: workflowPermission('results'),
    studio: workflowPermission('studio')
  };
  document.querySelectorAll('.journey-step[data-step-page]').forEach(step => {
    const target = step.dataset.stepPage;
    const allowed = Boolean(permissions[target]);
    step.disabled = !allowed;
    step.setAttribute('aria-disabled', String(!allowed));
    step.classList.toggle('is-locked', !allowed);
    step.classList.toggle('is-complete',
      (target === 'archive' && WORKFLOW_STATE.dataReady && WORKFLOW_STATE.dataReviewed) ||
      (target === 'analysis' && WORKFLOW_STATE.analysisComplete) ||
      (target === 'results' && WORKFLOW_STATE.resultsReviewed)
    );
    if(!allowed) step.title = workflowLockMessage(target);
    else step.removeAttribute('title');
  });

  // Keep every in-page navigation control consistent with the stepper.
  document.querySelectorAll('[data-requires-review]').forEach(button => {
    const locked = _tutorialCompleted && !_tourActive && !WORKFLOW_STATE.resultsReviewed;
    button.disabled = locked;
    button.setAttribute('aria-disabled', String(locked));
    button.classList.toggle('workflow-locked', locked);
    if(locked) button.title = 'Selesaikan tinjauan hasil sebelum membuka visualisasi 3D.';
    else button.removeAttribute('title');
  });

  const selectedPlanetAvailable = isRenderableAnalyzedPlanet(studioPlanetState) &&
    getAnalyzedPlanetRows().some(row => String(row.report_id) === String(studioPlanetState.report_id));
  document.querySelectorAll('[data-requires-selected-planet]').forEach(control => {
    const locked = _tutorialCompleted && !_tourActive && !selectedPlanetAvailable;
    control.disabled = locked;
    control.setAttribute('aria-disabled', String(locked));
    control.classList.toggle('workflow-locked', locked);
    if(locked) control.title = 'Pilih kandidat dari daftar hasil analisis terlebih dahulu.';
    else control.removeAttribute('title');
  });

  document.querySelectorAll('button[onclick]').forEach(button => {
    const code = button.getAttribute('onclick') || '';
    let target = null;
    const match = code.match(/switchPage\(['\"](archive|analysis|results|studio)['\"]\)/);
    if(match) target = match[1];
    if(code.includes('openReportPlanetStudio()')) target = 'studio';
    if(!target || target === 'archive') return;
    const allowed = Boolean(permissions[target]);
    button.disabled = !allowed;
    button.setAttribute('aria-disabled', String(!allowed));
    button.classList.toggle('workflow-locked', !allowed);
    if(!allowed) button.title = workflowLockMessage(target);
    else if(button.classList.contains('workflow-locked')) button.removeAttribute('title');
  });

  const dataReviewButton = document.getElementById('complete-data-step-btn');
  if(dataReviewButton){
    dataReviewButton.disabled = !WORKFLOW_STATE.dataReady;
    dataReviewButton.textContent = WORKFLOW_STATE.dataReviewed
      ? 'Tahap 1 selesai ✓ · Lanjut ke input kandidat →'
      : 'Saya sudah meninjau data dan model · Selesaikan tahap 1 →';
    dataReviewButton.setAttribute('onclick', WORKFLOW_STATE.dataReviewed ? "switchPage('analysis')" : 'completeDataReview()');
    dataReviewButton.setAttribute('aria-disabled', String(!WORKFLOW_STATE.dataReady));
  }
  const reviewButton = document.getElementById('review-results-btn');
  if(reviewButton){
    reviewButton.disabled = !WORKFLOW_STATE.analysisComplete;
    reviewButton.textContent = WORKFLOW_STATE.resultsReviewed
      ? 'Hasil sudah ditinjau ✓ · Buka visualisasi 3D →'
      : 'Saya sudah meninjau hasil · Buka tahap 4 →';
    reviewButton.title = WORKFLOW_STATE.analysisComplete ? '' : workflowLockMessage('results');
  }
  let currentPage = document.querySelector('.page.active');
  if(currentPage){
    const activeName = currentPage.id.replace('page-','');
    if(!workflowPermission(activeName)){
      const fallbackName = workflowPermission('analysis') ? 'analysis' : 'archive';
      currentPage.classList.remove('active');
      const fallbackPage = document.getElementById('page-' + fallbackName);
      if(fallbackPage) fallbackPage.classList.add('active');
      currentPage = fallbackPage || document.getElementById('page-archive');
    }
  }
  if(currentPage) setJourneyStep(currentPage.id.replace('page-',''));
}

function getAnalyzedPlanetRows(){
  const rows = Array.isArray(_historyRows) ? _historyRows.filter(row => validReportId(String(row.report_id || ''))) : [];
  const merged = rows.slice();
  if(lastReportPlanet && validReportId(String(lastReportPlanet.report_id || ''))){
    const currentId = String(lastReportPlanet.report_id);
    const existingIndex = merged.findIndex(row => String(row.report_id) === currentId);
    const currentRecord = {...(existingIndex >= 0 ? merged[existingIndex] : {}), ...lastReportPlanet,
      identifier:lastReportPlanet.identifier || lastReportPlanet.name || (existingIndex >= 0 ? merged[existingIndex].identifier : ''),
      _currentSessionReport:true};
    if(existingIndex >= 0) merged[existingIndex] = currentRecord;
    else merged.unshift(currentRecord);
  }
  return merged;
}

function isRenderableAnalyzedPlanet(record){
  if(!record || !validReportId(String(record.report_id || ''))) return false;
  const planetRadius = Number(record.pl_rade);
  const starRadius = Number(record.st_rad);
  return Number.isFinite(planetRadius) && planetRadius > 0 &&
         Number.isFinite(starRadius) && starRadius > 0;
}

/* ---------- Curated astrophysical specimens for 3D presets ---------- */
const EXOPLANET_SPECIMENS = {
  trappist1e: {
    key: 'trappist1e',
    name: 'TRAPPIST-1e',
    tic_id: '278892590',
    badge: 'Kisaran suhu sedang',
    category: 'Planet berbatu (perkiraan ukuran)',
    pl_orbper: 6.101,
    pl_trandurh: 0.95,
    pl_trandep: 5180,
    pl_rade: 0.92,
    pl_insol: 0.66,
    pl_eqt: 251,
    st_tmag: 14.0,
    st_dist: 12.43,
    st_teff: 2566,
    st_logg: 5.24,
    st_rad: 0.12,
    description: 'Salah satu planet berbatu di sistem TRAPPIST-1. Model memperkirakan planet ini menerima sekitar 66% energi yang diterima Bumi dan memiliki suhu kesetimbangan sekitar 251 K. Angka tersebut belum memberi tahu apakah permukaannya memiliki air cair atau kondisi yang mendukung kehidupan.'
  },
  wasp12b: {
    key: 'wasp12b',
    name: 'WASP-12b',
    tic_id: '86396382',
    badge: 'Jupiter panas',
    category: 'Raksasa gas',
    pl_orbper: 1.091,
    pl_trandurh: 3.01,
    pl_trandep: 13800,
    pl_rade: 19.4,
    pl_insol: 4120,
    pl_eqt: 2580,
    st_tmag: 11.1,
    st_dist: 427.0,
    st_teff: 6360,
    st_logg: 4.16,
    st_rad: 1.66,
    description: 'Planet raksasa gas yang mengorbit sangat dekat dengan bintangnya. Satu putaran orbitnya hanya sekitar 1,1 hari, dan suhu kesetimbangannya sangat tinggi. Tarikan gravitasi bintang juga dapat membuat bentuk planet ini sedikit memanjang.'
  },
  gj1214b: {
    key: 'gj1214b',
    name: 'GJ 1214b',
    tic_id: '467929202',
    badge: 'Sub-Neptunus',
    category: 'Planet kaya gas atau volatil',
    pl_orbper: 1.580,
    pl_trandurh: 0.88,
    pl_trandep: 13500,
    pl_rade: 2.74,
    pl_insol: 16.4,
    pl_eqt: 596,
    st_tmag: 11.5,
    st_dist: 14.65,
    st_teff: 3250,
    st_logg: 5.02,
    st_rad: 0.22,
    description: 'Planet berukuran di antara Bumi dan Neptunus. Pengamatan menunjukkan atmosfernya sulit ditembus cahaya pada banyak panjang gelombang, kemungkinan karena adanya awan atau kabut tebal di atmosfer.'
  },
  cancri55e: {
    key: 'cancri55e',
    name: '55 Cancri e (Janssen)',
    tic_id: '332064670',
    badge: 'Super-Bumi sangat panas',
    category: 'Planet berbatu sangat panas',
    pl_orbper: 0.736,
    pl_trandurh: 1.58,
    pl_trandep: 380,
    pl_rade: 1.88,
    pl_insol: 2450,
    pl_eqt: 1958,
    st_tmag: 5.2,
    st_dist: 12.59,
    st_teff: 5172,
    st_logg: 4.43,
    st_rad: 0.94,
    description: 'Planet berbatu yang sangat panas dan mengorbit bintangnya dalam waktu kurang dari satu hari. Suhu ekstremnya membuat permukaan sisi siang diperkirakan dapat berupa batuan cair atau lautan magma.'
  },
  toi700d: {
    key: 'toi700d',
    name: 'TOI-700 d',
    tic_id: '150428135',
    badge: 'Kandidat di sekitar zona sedang',
    category: 'Super-Earth Temperat',
    pl_orbper: 37.42,
    pl_trandurh: 3.21,
    pl_trandep: 745,
    pl_rade: 1.14,
    pl_insol: 0.86,
    pl_eqt: 269,
    st_tmag: 10.9,
    st_dist: 31.13,
    st_teff: 3480,
    st_logg: 4.81,
    st_rad: 0.42,
    description: 'Kandidat planet berukuran mendekati Bumi yang ditemukan oleh misi TESS di sekitar bintang katai merah. Posisi pada kisaran energi yang menarik untuk dikaji belum berarti planet ini pasti layak huni.'
  },
  falsepos: {
    key: 'falsepos',
    name: 'Contoh Simulasi Sinyal Bukan Planet',
    tic_id: '',
    badge: 'Contoh sinyal yang tidak cocok',
    category: 'Simulasi sinyal bintang ganda',
    pl_orbper: 1.42,
    pl_trandurh: 4.95,
    pl_trandep: 42000,
    pl_rade: 1.50,
    pl_insol: 680,
    pl_eqt: 1450,
    st_tmag: 10.2,
    st_dist: 240.0,
    st_teff: 6100,
    st_logg: 4.30,
    st_rad: 1.15,
    description: 'Contoh buatan untuk latihan. Kedalaman cahaya yang turun (42.000 ppm) jauh lebih besar daripada perkiraan sederhana untuk objek berjari-jari 1,5 kali Bumi. Pola seperti ini dapat mengarah pada kemungkinan gerhana bintang ganda, tetapi contoh ini bukan objek nyata di katalog.'
  }
};

let currentCloseupPlanet = null;
let studioPlanetState = null;
let modalPlanetState = null;

/* ---------- Utilities ---------- */
function pick(obj, ...keys){
  if(!obj) return undefined;
  for(const k of keys){
    if(obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}
function esc(s){
  if(s === null || s === undefined) return '';
  return String(s).replace(/[&<>"']/g, c => (
    {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]
  ));
}
function fmtNum(v, digits){
  if(v === undefined || v === null || v === '') return '—';
  const n = Number(v);
  if(!isFinite(n)) return esc(String(v));
  const d = (digits === undefined) ? 3 : digits;
  return n.toLocaleString('id-ID', {minimumFractionDigits: d, maximumFractionDigits: d});
}
function fmtPct(v, digits){
  if(v === undefined || v === null || v === '') return '—';
  const n = Number(v);
  if(!isFinite(n)) return '—';
  const d = (digits === undefined) ? 1 : digits;
  return (n * 100).toFixed(d) + '%';
}
function fmtDateTime(d){
  if(!(d instanceof Date)) d = new Date(d);
  if(isNaN(d)) return '—';
  const p = n => String(n).padStart(2,'0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) +
         ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/* ---------- Astrophysical classification helper for 3D rendering ---------- */
function classifyExoplanetPhysics(p){
  const rade = Number(p.pl_rade) || 1.2;
  const eqt = Number(p.pl_eqt) || 450;
  const insol = Number(p.pl_insol) || 1.0;
  const strad = Number(p.st_rad) || 1.0;
  const steff = Number(p.st_teff) || 5778;
  const orbper = Number(p.pl_orbper) || 10.0;

  let planetType = 'Ukuran super-Bumi (perkiraan)';
  let regime = 'berbatu';
  if(rade < 1.25){ planetType = 'Ukuran mendekati Bumi'; regime = 'rocky'; }
  else if(rade < 2.0){ planetType = 'Ukuran super-Bumi'; regime = 'rocky'; }
  else if(rade < 4.0){ planetType = 'Ukuran sub-Neptunus'; regime = 'subneptune'; }
  else if(rade < 8.0){ planetType = 'Ukuran mirip Neptunus'; regime = 'icegiant'; }
  else { planetType = 'Ukuran raksasa gas (mirip Jupiter)'; regime = 'gasgiant'; }

  let thermalZone = 'Hangat';
  let surfaceStyle = 'temperate';
  let atmosColor = 0x5ca4e6;
  let hasRings = false;

  if(regime === 'rocky'){
    if(eqt >= 950){
      thermalZone = 'Sangat panas';
      surfaceStyle = 'lava';
      atmosColor = 0xff6a33;
    } else if(eqt >= 340){
      thermalZone = 'Panas';
      surfaceStyle = 'arid';
      atmosColor = 0xe8a45c;
    } else if(eqt >= 195){
      thermalZone = 'Suhu sedang (perkiraan)';
      surfaceStyle = 'temperate';
      atmosColor = 0x5db2ff;
    } else {
      thermalZone = 'Sangat dingin';
      surfaceStyle = 'ice';
      atmosColor = 0x9ce3ff;
    }
  } else if(regime === 'subneptune'){
    thermalZone = eqt > 750 ? 'Sub-Neptunus panas' : 'Sub-Neptunus lebih sejuk';
    surfaceStyle = 'subneptune';
    atmosColor = 0x4dd2d6;
  } else if(regime === 'icegiant'){
    thermalZone = eqt > 600 ? 'Neptunus panas' : 'Raksasa es dingin';
    surfaceStyle = 'icegiant';
    atmosColor = 0x4b7be5;
    hasRings = eqt < 420;
  } else {
    if(eqt >= 1100){
      thermalZone = 'Raksasa gas sangat panas';
      surfaceStyle = 'hotjupiter';
      atmosColor = 0xff7b42;
    } else {
      thermalZone = 'Raksasa gas lebih sejuk';
      surfaceStyle = 'gasgiant';
      atmosColor = 0xe3b374;
      hasRings = eqt < 750;
    }
  }

  let starClass = 'Kelas G (Mirip Matahari)';
  let starColorHex = '#ffe29a';
  if(steff >= 7500){ starClass = 'Kelas A (Putih Kebiruan)'; starColorHex = '#cfe4ff'; }
  else if(steff >= 6000){ starClass = 'Kelas F (Putih Kekuningan)'; starColorHex = '#fff5d6'; }
  else if(steff >= 5200){ starClass = 'Kelas G (Kuning Matahari)'; starColorHex = '#ffe08c'; }
  else if(steff >= 3700){ starClass = 'Kelas K (Jingga Hangat)'; starColorHex = '#ffb469'; }
  else { starClass = 'Kelas M (Katai Merah)'; starColorHex = '#ff7648'; }

  const ratio = (rade * 6371) / (strad * 695700);
  const calcDepthPpm = (ratio * ratio) * 1e6;
  const measuredDepth = (p.pl_trandep != null && isFinite(Number(p.pl_trandep)))
    ? Number(p.pl_trandep) : calcDepthPpm;

  return {
    rade, eqt, insol, strad, steff, orbper,
    planetType, regime, thermalZone, surfaceStyle, atmosColor, hasRings,
    starClass, starColorHex,
    radiusRatio: ratio,
    expectedDepthPpm: calcDepthPpm,
    displayDepthPpm: measuredDepth
  };
}

/* =========================================================
   3D PLANET CLOSE-UP & TRANSIT ENGINE (Three.js + Fallback)
   ========================================================= */
class Exoplanet3DEngine {
  constructor(stageEl, transitCanvasEl, options = {}){
    this.stageEl = stageEl;
    this.transitCanvasEl = transitCanvasEl;
    this.options = options;
    this.planetData = null;
    this.phys = null;
    this.cameraMode = options.initialMode || 'closeup';
    this.showGraticule = false;

    this.targetDistance = 2.15;
    this.currentDistance = 2.15;
    this.targetYaw = 0.42;
    this.currentYaw = 0.42;
    this.targetPitch = 0.16;
    this.currentPitch = 0.16;
    this.isDragging = false;
    this.lastMouse = {x:0, y:0};
    this.orbitPhase = 0.18;
    this.clock = 0;
    this.useWebGL = false;

    this._buildOverlayHUD();
    this._initRenderer();
    this._bindInteractions();
    if(this.planetGroup) this.planetGroup.visible = false;
    if(options.initialPlanet) this.setPlanet(options.initialPlanet);
    else this._showEmptyState();
    this._startLoop();
  }

  _showEmptyState(){
    if(this.planetGroup) this.planetGroup.visible = false;
    if(this.earthGroup) this.earthGroup.visible = false;
    if(this.starGroup) this.starGroup.visible = false;
    this.cameraMode = 'closeup';
    this.targetDistance = 2.15;
    this.targetPitch = 0.16;
    if(this.hudClass) this.hudClass.textContent = 'MENUNGGU HASIL ANALISIS';
    if(this.hudName) this.hudName.textContent = 'Belum ada kandidat dipilih';
    if(this.hudSub) this.hudSub.textContent = 'Pilih objek dari daftar laporan analisis tersimpan.';
    if(this.hudTel) this.hudTel.innerHTML = '';
    if(this.hudEmpty) this.hudEmpty.style.display = 'block';
    this._drawTransitCurve();
    this._render2DFallback();
  }

  clearPlanet(){
    this.planetData = null;
    this.phys = null;
    this._showEmptyState();
  }

  _buildOverlayHUD(){
    if(!this.stageEl) return;
    this.stageEl.innerHTML =
      '<div class="hud-corners"></div>' +
      '<div class="hud-top-left">' +
        '<div class="hud-planet-class" data-hud="class">—</div>' +
        '<div class="hud-planet-name" data-hud="name">—</div>' +
        '<div class="hud-planet-sub" data-hud="sub">—</div>' +
      '</div>' +
      '<div class="hud-top-right" data-hud="telemetry"></div>' +
      '<div class="planet-empty-state" data-hud="empty" style="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:5;padding:12px 18px;border:1px solid rgba(224,217,204,.28);border-radius:10px;background:rgba(24,22,29,.78);color:#f3eee4;text-align:center;max-width:82%;font-size:12px;line-height:1.6;">Pilih satu kandidat dari daftar hasil analisis untuk menampilkan planet.</div>' +
      '<div class="hud-bottom-bar">' +
        '<div class="hud-hint">Seret 360° untuk inspeksi permukaan · Gulir / tombol untuk zoom Lihat dekat</div>' +
        '<div class="hud-zoom-group">' +
          '<button type="button" class="hud-zoom-btn" data-zoom="in" title="Perbesar Lihat dekat">+</button>' +
          '<button type="button" class="hud-zoom-btn" data-zoom="out" title="Perkecil">−</button>' +
          '<button type="button" class="hud-zoom-btn" data-zoom="reset" title="Reset Sudut">⟲</button>' +
        '</div>' +
      '</div>';

    this.hudClass = this.stageEl.querySelector('[data-hud="class"]');
    this.hudName = this.stageEl.querySelector('[data-hud="name"]');
    this.hudSub = this.stageEl.querySelector('[data-hud="sub"]');
    this.hudTel = this.stageEl.querySelector('[data-hud="telemetry"]');
    this.hudEmpty = this.stageEl.querySelector('[data-hud="empty"]');

    this.stageEl.querySelectorAll('[data-zoom]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const act = btn.getAttribute('data-zoom');
        if(act === 'in') this.targetDistance = Math.max(1.52, this.targetDistance * 0.82);
        else if(act === 'out') this.targetDistance = Math.min(9.5, this.targetDistance * 1.22);
        else this.setCameraMode(this.cameraMode);
      });
    });
  }

  _initRenderer(){
    if(!this.stageEl) return;
    const w = this.stageEl.clientWidth || 640;
    const h = this.stageEl.clientHeight || 360;

    if(typeof window.THREE !== 'undefined'){
      try{
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(38, w / h, 0.1, 100);
        this.renderer = new THREE.WebGLRenderer({antialias:true, alpha:true, powerPreference:'high-kinerja'});
        this.renderer.setSize(w, h);
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.stageEl.insertBefore(this.renderer.domElement, this.stageEl.firstChild);

        const starGeo = new THREE.BufferGeometry();
        const starCount = 650;
        const pos = new Float32Array(starCount * 3);
        for(let i = 0; i < starCount * 3; i++){
          pos[i] = (Math.random() - 0.5) * 48;
        }
        starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        const starMat = new THREE.PointsMaterial({color:0xdfd8cf, size:0.08, transparent:true, opacity:0.65});
        this.starfield = new THREE.Points(starGeo, starMat);
        this.scene.add(this.starfield);

        this.ambientLight = new THREE.AmbientLight(0x3a3644, 0.55);
        this.scene.add(this.ambientLight);

        this.sunLight = new THREE.DirectionalLight(0xfff1d6, 2.35);
        this.sunLight.position.set(5.5, 1.8, 3.8);
        this.scene.add(this.sunLight);

        this.rimFillLight = new THREE.DirectionalLight(0x6e85a6, 0.35);
        this.rimFillLight.position.set(-4.5, -2.0, -3.5);
        this.scene.add(this.rimFillLight);

        this.planetGroup = new THREE.Group();
        this.scene.add(this.planetGroup);

        const sphereGeo = new THREE.SphereGeometry(1, 64, 48);
        this.planetMat = new THREE.MeshStandardMaterial({
          roughness: 0.72,
          metalness: 0.08,
          bumpScale: 0.028
        });
        this.planetMesh = new THREE.Mesh(sphereGeo, this.planetMat);
        this.planetGroup.add(this.planetMesh);

        const cloudGeo = new THREE.SphereGeometry(1.018, 56, 40);
        this.cloudMat = new THREE.MeshStandardMaterial({
          transparent: true,
          opacity: 0.65,
          depthWrite: false,
          roughness: 0.9
        });
        this.cloudMesh = new THREE.Mesh(cloudGeo, this.cloudMat);
        this.planetGroup.add(this.cloudMesh);

        this.atmosMat = new THREE.ShaderMaterial({
          uniforms: {
            glowColor: {value: new THREE.Color(0x5db2ff)},
            viewVector: {value: new THREE.Vector3(0, 0, 1)}
          },
          vertexShader: `
            varying float vIntensity;
            void main() {
              vec3 vNormal = normalize(normalMatrix * normal);
              vec3 vNormel = normalize(vec3(0.0, 0.0, 1.0));
              vIntensity = pow(0.68 - dot(vNormal, vNormel), 2.8);
              gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
          `,
          fragmentShader: `
            uniform vec3 glowColor;
            varying float vIntensity;
            void main() {
              gl_FragColor = vec4(glowColor, 1.0) * clamp(vIntensity, 0.0, 0.92);
            }
          `,
          side: THREE.BackSide,
          blending: THREE.AdditiveBlending,
          transparent: true,
          depthWrite: false
        });
        const atmosGeo = new THREE.SphereGeometry(1.075, 48, 36);
        this.atmosMesh = new THREE.Mesh(atmosGeo, this.atmosMat);
        this.planetGroup.add(this.atmosMesh);

        const ringGeo = new THREE.RingGeometry(1.32, 2.08, 72);
        this.ringMat = new THREE.MeshBasicMaterial({
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.72
        });
        this.ringMesh = new THREE.Mesh(ringGeo, this.ringMat);
        this.ringMesh.rotation.x = Math.PI * 0.42;
        this.ringMesh.visible = false;
        this.planetGroup.add(this.ringMesh);

        const gratGeo = new THREE.SphereGeometry(1.028, 24, 16);
        const gratMat = new THREE.MeshBasicMaterial({
          color: 0xc4d36c,
          wireframe: true,
          transparent: true,
          opacity: 0.22
        });
        this.graticuleMesh = new THREE.Mesh(gratGeo, gratMat);
        this.graticuleMesh.visible = false;
        this.planetGroup.add(this.graticuleMesh);

        this.earthGroup = new THREE.Group();
        const earthGeo = new THREE.SphereGeometry(1, 40, 32);
        const earthTex = this._generatePlanetTexture('temperate', 42, true);
        const earthMat = new THREE.MeshStandardMaterial({
          map: earthTex.map,
          bumpMap: earthTex.bump,
          bumpScale: 0.02,
          roughness: 0.65
        });
        this.earthMesh = new THREE.Mesh(earthGeo, earthMat);
        this.earthGroup.add(this.earthMesh);
        this.earthGroup.visible = false;
        this.scene.add(this.earthGroup);

        this.starGroup = new THREE.Group();
        const hostStarGeo = new THREE.SphereGeometry(1.75, 48, 36);
        this.hostStarMat = new THREE.MeshBasicMaterial({color: 0xffd27d});
        this.hostStarMesh = new THREE.Mesh(hostStarGeo, this.hostStarMat);
        this.starGroup.add(this.hostStarMesh);

        const orbitCurve = new THREE.RingGeometry(3.38, 3.41, 96);
        const orbitMat = new THREE.MeshBasicMaterial({
          color: 0xc4d36c, side: THREE.DoubleSide, transparent: true, opacity: 0.35
        });
        this.orbitRing = new THREE.Mesh(orbitCurve, orbitMat);
        this.orbitRing.rotation.x = Math.PI / 2;
        this.starGroup.add(this.orbitRing);
        this.starGroup.visible = false;
        this.scene.add(this.starGroup);

        this.useWebGL = true;
      }catch(err){
        console.warn('WebGL fallback to 2D canvas:', err);
        this.useWebGL = false;
      }
    }

    if(!this.useWebGL){
      this.fallbackCanvas = document.createElement('canvas');
      this.fallbackCanvas.width = w;
      this.fallbackCanvas.height = h;
      this.stageEl.insertBefore(this.fallbackCanvas, this.stageEl.firstChild);
      this.fallbackCtx = this.fallbackCanvas.getContext('2d');
    }

    if(window.ResizeObserver){
      this.resizeObs = new ResizeObserver(() => this._onResize());
      this.resizeObs.observe(this.stageEl);
    }
  }

  _onResize(){
    if(!this.stageEl) return;
    const w = this.stageEl.clientWidth || 640;
    const h = this.stageEl.clientHeight || 360;
    if(this.useWebGL && this.renderer && this.camera){
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
    }else if(this.fallbackCanvas){
      this.fallbackCanvas.width = w;
      this.fallbackCanvas.height = h;
    }
  }

  _bindInteractions(){
    if(!this.stageEl) return;
    const onDown = (x, y) => {
      this.isDragging = true;
      this.lastMouse = {x, y};
    };
    const onMove = (x, y) => {
      if(!this.isDragging) return;
      const dx = x - this.lastMouse.x;
      const dy = y - this.lastMouse.y;
      this.lastMouse = {x, y};
      this.targetYaw += dx * 0.0085;
      this.targetPitch = Math.max(-1.25, Math.min(1.25, this.targetPitch + dy * 0.0075));
    };
    const onUp = () => { this.isDragging = false; };

    this.stageEl.addEventListener('mousedown', e => onDown(e.clientX, e.clientY));
    window.addEventListener('mousemove', e => onMove(e.clientX, e.clientY));
    window.addEventListener('mouseup', onUp);

    this.stageEl.addEventListener('touchstart', e => {
      if(e.touches.length === 1) onDown(e.touches[0].clientX, e.touches[0].clientY);
    }, {passive:true});
    this.stageEl.addEventListener('touchmove', e => {
      if(e.touches.length === 1) onMove(e.touches[0].clientX, e.touches[0].clientY);
    }, {passive:true});
    this.stageEl.addEventListener('touchend', onUp);

    this.stageEl.addEventListener('wheel', e => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.09 : 0.91;
      this.targetDistance = Math.max(1.52, Math.min(9.5, this.targetDistance * factor));
    }, {passive:false});
  }

  _hashString(str){
    let h = 2166136261;
    const s = String(str || 'exoplanet');
    for(let i = 0; i < s.length; i++){
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
  }

  _generatePlanetTexture(style, seed, isEarth = false){
    const W = 512, H = 256;
    const cMap = document.createElement('canvas'); cMap.width = W; cMap.height = H;
    const ctx = cMap.getContext('2d');

    const cBump = document.createElement('canvas'); cBump.width = W; cBump.height = H;
    const bCtx = cBump.getContext('2d');

    const cCloud = document.createElement('canvas'); cCloud.width = W; cCloud.height = H;
    const clCtx = cCloud.getContext('2d');

    const cEmissive = document.createElement('canvas'); cEmissive.width = W; cEmissive.height = H;
    const emCtx = cEmissive.getContext('2d');
    emCtx.fillStyle = '#000000';
    emCtx.fillRect(0, 0, W, H);

    const noise = (x, y, s) => {
      const n = Math.sin(x * 12.9898 + y * 78.233 + s * 37.719) * 43758.5453;
      return n - Math.floor(n);
    };
    const smoothNoise = (x, y, s) => {
      const ix = Math.floor(x), iy = Math.floor(y);
      const fx = x - ix, fy = y - iy;
      const ux = fx * fx * (3 - 2 * fx);
      const uy = fy * fy * (3 - 2 * fy);
      const a = noise(ix, iy, s);
      const b = noise(ix + 1, iy, s);
      const c = noise(ix, iy + 1, s);
      const d = noise(ix + 1, iy + 1, s);
      return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
    };
    const fbm = (x, y, s) => {
      let v = 0, amp = 0.5, freq = 1;
      for(let o = 0; o < 4; o++){
        v += smoothNoise(x * freq, y * freq, s + o * 13) * amp;
        freq *= 2.05;
        amp *= 0.5;
      }
      return v;
    };

    const img = ctx.createImageData(W, H);
    const bImg = bCtx.createImageData(W, H);
    const clImg = clCtx.createImageData(W, H);
    const emImg = emCtx.createImageData(W, H);

    for(let y = 0; y < H; y++){
      const v = y / H;
      const lat = Math.abs(v - 0.5) * 2.0;
      for(let x = 0; x < W; x++){
        const u = x / W;
        const angle = u * Math.PI * 2;
        const nx = Math.cos(angle) * 2.4 + 4.0;
        const nz = Math.sin(angle) * 2.4 + 4.0;
        const ny = v * 4.5;
        const n = fbm(nx + nz * 0.5, ny, seed % 997);
        const detail = fbm(nx * 2.5, ny * 2.5, (seed + 71) % 997);

        let r = 80, g = 110, b = 150, bump = 128, clAlpha = 0, er = 0, eg = 0, eb = 0;

        if(isEarth || style === 'temperate'){
          const polar = lat + (n - 0.5) * 0.18 > 0.84;
          if(polar){
            r = 236; g = 242; b = 248; bump = 145;
          } else if(n > 0.51){
            const elev = (n - 0.51) / 0.49;
            r = 68 + elev * 95 + detail * 25;
            g = 112 + elev * 68 + detail * 18;
            b = 64 + elev * 45;
            bump = 145 + elev * 95;
          } else {
            const depth = n / 0.51;
            r = 22 + depth * 28;
            g = 64 + depth * 66;
            b = 128 + depth * 72;
            bump = 110;
          }
          const cNoise = fbm(nx * 1.4 + 2.2, ny * 2.1, (seed + 313) % 997);
          if(cNoise > 0.54) clAlpha = Math.min(225, (cNoise - 0.54) * 520);
        }
        else if(style === 'lava'){
          r = 38 + detail * 32;
          g = 32 + detail * 24;
          b = 34 + detail * 22;
          bump = 115 + detail * 90;
          const fissure = Math.abs(n - 0.5);
          if(fissure < 0.048){
            const heat = 1.0 - (fissure / 0.048);
            r = 255; g = Math.floor(95 + heat * 135); b = Math.floor(20 + heat * 50);
            er = 255; eg = Math.floor(80 + heat * 120); eb = 15;
            bump = 90;
          }
          if(detail > 0.72) clAlpha = 55;
        }
        else if(style === 'arid'){
          r = 165 + n * 65 + detail * 20;
          g = 104 + n * 48 + detail * 15;
          b = 62 + n * 32;
          bump = 120 + n * 105;
          if(detail > 0.66) clAlpha = 70;
        }
        else if(style === 'ice'){
          r = 175 + n * 65;
          g = 212 + n * 38;
          b = 235 + n * 20;
          bump = 125 + detail * 85;
          if(Math.abs(n - 0.48) < 0.025){
            r = 115; g = 165; b = 205; bump = 95;
          }
          if(detail > 0.65) clAlpha = 85;
        }
        else if(style === 'subneptune'){
          const band = Math.sin(v * 22 + n * 3.5) * 0.5 + 0.5;
          r = 42 + band * 36 + detail * 18;
          g = 128 + band * 64 + detail * 22;
          b = 176 + band * 58;
          bump = 126 + band * 12;
          const cNoise = fbm(nx * 1.1, ny * 4.5, (seed + 91) % 997);
          if(cNoise > 0.5) clAlpha = Math.min(185, (cNoise - 0.5) * 360);
        }
        else if(style === 'icegiant'){
          const band = Math.sin(v * 26 + n * 2.8) * 0.5 + 0.5;
          r = 45 + band * 34;
          g = 86 + band * 58;
          b = 185 + band * 55;
          bump = 126 + band * 10;
          if(detail > 0.62) clAlpha = 110;
        }
        else if(style === 'hotjupiter'){
          const band = Math.sin(v * 30 + n * 4.2) * 0.5 + 0.5;
          r = 168 + band * 78;
          g = 74 + band * 68;
          b = 42 + band * 38;
          bump = 125 + band * 15;
          if(band > 0.78){
            er = Math.floor((band - 0.78) * 420);
            eg = Math.floor((band - 0.78) * 160);
            eb = 20;
          }
          if(detail > 0.58) clAlpha = 125;
        }
        else {
          const band = Math.sin(v * 34 + n * 4.0) * 0.5 + 0.5;
          r = 178 + band * 58 + detail * 15;
          g = 142 + band * 54 + detail * 12;
          b = 98 + band * 44;
          bump = 125 + band * 14;
          if(detail > 0.56) clAlpha = 135;
        }

        const idx = (y * W + x) * 4;
        img.data[idx] = Math.min(255, Math.max(0, r));
        img.data[idx + 1] = Math.min(255, Math.max(0, g));
        img.data[idx + 2] = Math.min(255, Math.max(0, b));
        img.data[idx + 3] = 255;

        bImg.data[idx] = bImg.data[idx + 1] = bImg.data[idx + 2] = Math.min(255, Math.max(0, bump));
        bImg.data[idx + 3] = 255;

        clImg.data[idx] = 248; clImg.data[idx + 1] = 246; clImg.data[idx + 2] = 242;
        clImg.data[idx + 3] = Math.min(255, Math.max(0, clAlpha));

        emImg.data[idx] = er; emImg.data[idx + 1] = eg; emImg.data[idx + 2] = eb;
        emImg.data[idx + 3] = 255;
      }
    }

    ctx.putImageData(img, 0, 0);
    bCtx.putImageData(bImg, 0, 0);
    clCtx.putImageData(clImg, 0, 0);
    emCtx.putImageData(emImg, 0, 0);

    if(typeof window.THREE === 'undefined') return {cMap, cCloud};

    const map = new THREE.CanvasTexture(cMap);
    const bump = new THREE.CanvasTexture(cBump);
    const clouds = new THREE.CanvasTexture(cCloud);
    const emissive = new THREE.CanvasTexture(cEmissive);
    return {map, bump, clouds, emissive, cMap, cCloud};
  }

  _generateRingTexture(style){
    const W = 256, H = 32;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    for(let x = 0; x < W; x++){
      const t = x / W;
      const band = Math.sin(t * 42) * 0.5 + 0.5;
      const gap = (t > 0.55 && t < 0.62) ? 0.1 : 1.0;
      const alpha = Math.sin(t * Math.PI) * (0.35 + band * 0.5) * gap;
      ctx.fillStyle = style === 'icegiant'
        ? `rgba(140, 175, 235, ${alpha.toFixed(3)})`
        : `rgba(218, 195, 158, ${alpha.toFixed(3)})`;
      ctx.fillRect(x, 0, 1, H);
    }
    return new THREE.CanvasTexture(c);
  }

  setPlanet(data){
    const radius = Number(data && data.pl_rade);
    const starRadius = Number(data && data.st_rad);
    const reportId = String(data && data.report_id || '');
    const existsInAnalysisList = validReportId(reportId) &&
      getAnalyzedPlanetRows().some(row => String(row.report_id || '') === reportId);
    if(!data || !data._isAnalyzedRecord || !existsInAnalysisList ||
       !Number.isFinite(radius) || radius <= 0 || !Number.isFinite(starRadius) || starRadius <= 0){
      return false;
    }
    this.planetData = {...data};
    this.phys = classifyExoplanetPhysics(this.planetData);
    if(this.planetGroup) this.planetGroup.visible = true;
    if(this.hudEmpty) this.hudEmpty.style.display = 'none';
    const seed = this._hashString(this.planetData.name || this.planetData.object_id || this.planetData.tic_id);

    if(this.hudClass) this.hudClass.textContent = this.phys.thermalZone;
    if(this.hudName) this.hudName.textContent = this.planetData.name || this.planetData.object_id || 'Kandidat eksoplanet';
    if(this.hudSub){
      this.hudSub.textContent = `${this.phys.planetType} · Bintang ${this.phys.starClass}`;
    }
    if(this.hudTel){
      this.hudTel.innerHTML =
        `<div>Radius: <b>${fmtNum(this.phys.rade, 2)} R⊕</b></div>` +
        `<div>Suhu Eq: <b>${fmtNum(this.phys.eqt, 0)} K</b></div>` +
        `<div>Periode: <b>${fmtNum(this.phys.orbper, 2)} hari</b></div>` +
        `<div>Kedalaman: <b>${fmtNum(this.phys.displayDepthPpm, 0)} ppm</b></div>`;
    }

    if(this.useWebGL){
      const tex = this._generatePlanetTexture(this.phys.surfaceStyle, seed, false);
      this.planetMat.map = tex.map;
      this.planetMat.bumpMap = tex.bump;
      this.planetMat.emissiveMap = tex.emissive;
      this.planetMat.emissive = new THREE.Color(this.phys.surfaceStyle === 'lava' || this.phys.surfaceStyle === 'hotjupiter' ? 0xff5a26 : 0x000000);
      this.planetMat.emissiveIntensity = (this.phys.surfaceStyle === 'lava' || this.phys.surfaceStyle === 'hotjupiter') ? 1.15 : 0.0;
      this.planetMat.needsUpdate = true;

      this.cloudMat.map = tex.clouds;
      this.cloudMat.opacity = (this.phys.surfaceStyle === 'lava') ? 0.25 : 0.72;
      this.cloudMat.needsUpdate = true;

      this.atmosMat.uniforms.glowColor.value.setHex(this.phys.atmosColor);

      this.ringMesh.visible = this.phys.hasRings;
      if(this.phys.hasRings){
        this.ringMat.map = this._generateRingTexture(this.phys.surfaceStyle);
        this.ringMat.needsUpdate = true;
      }

      this.hostStarMat.color.set(this.phys.starColorHex);
      this.sunLight.color.set(this.phys.starColorHex);
    } else {
      this._2dTex = this._generatePlanetTexture(this.phys.surfaceStyle, seed, false);
    }

    this.cameraMode = this.options.initialMode || 'closeup';
    this.setCameraMode(this.cameraMode);
    this._drawTransitCurve();
    return true;
  }

  setCameraMode(mode){
    if(!this.phys || !this.planetData) return false;
    this.cameraMode = mode;
    if(this.useWebGL){
      this.earthGroup.visible = (mode === 'compare');
      this.starGroup.visible = (mode === 'transit');
    }

    if(mode === 'closeup'){
      this.targetDistance = 2.08;
      this.targetPitch = 0.14;
      if(this.useWebGL){
        this.planetGroup.position.set(0, 0, 0);
        this.planetGroup.scale.set(1, 1, 1);
      }
    } else if(mode === 'pole'){
      this.targetDistance = 2.25;
      this.targetPitch = 0.88;
      if(this.useWebGL){
        this.planetGroup.position.set(0, 0, 0);
        this.planetGroup.scale.set(1, 1, 1);
      }
    } else if(mode === 'compare'){
      this.targetDistance = 3.85;
      this.targetPitch = 0.08;
      if(this.useWebGL){
        const visualRatio = Math.max(0.45, Math.min(2.6, Math.pow(this.phys.rade, 0.55)));
        const earthScale = 0.62;
        const exoScale = earthScale * visualRatio;
        this.planetGroup.scale.set(exoScale, exoScale, exoScale);
        this.planetGroup.position.set(0.85, 0, 0);
        this.earthGroup.scale.set(earthScale, earthScale, earthScale);
        this.earthGroup.position.set(-1.35, -0.15, 0);
      }
    } else if(mode === 'transit'){
      this.targetDistance = 7.4;
      this.targetPitch = 0.18;
      if(this.useWebGL){
        const pScale = Math.max(0.22, Math.min(0.65, 0.24 + this.phys.rade * 0.025));
        this.planetGroup.scale.set(pScale, pScale, pScale);
      }
    }
  }

  toggleGraticule(){
    this.showGraticule = !this.showGraticule;
    if(this.graticuleMesh) this.graticuleMesh.visible = this.showGraticule;
    return this.showGraticule;
  }

  _drawTransitCurve(){
    const c = this.transitCanvasEl;
    if(!c) return;
    const w = c.clientWidth || 600;
    const h = c.clientHeight || 78;
    if(c.width !== w) c.width = w;
    if(c.height !== h) c.height = h;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    if(!this.phys || !this.planetData){
      ctx.fillStyle = 'rgba(80,74,85,.75)';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Kurva transit menunggu kandidat yang dianalisis.', w / 2, Math.max(18, h / 2));
      const pending = this.options.readoutId ? document.getElementById(this.options.readoutId) : null;
      if(pending) pending.textContent = 'Belum ada kandidat yang dimuat.';
      return;
    }

    ctx.strokeStyle = 'rgba(48, 42, 51, 0.09)';
    ctx.lineWidth = 1;
    for(let gx = 0; gx < w; gx += 28){
      ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
    }
    for(let gy = 0; gy < h; gy += 19){
      ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
    }

    const depthPpm = this.phys.displayDepthPpm;
    const visualDip = Math.min(0.66, Math.max(0.08, Math.log10(Math.max(10, depthPpm)) / 7.2));
    const baseLineY = 16;
    const dipBottomY = baseLineY + visualDip * (h - 28);

    const period = Math.max(0.2, this.phys.orbper);
    const durH = Number(this.planetData.pl_trandurh) || Math.min(period * 2.4, 3.0);
    const durFrac = Math.min(0.36, Math.max(0.07, (durH / (period * 24)) * 2.2));
    const ingressW = durFrac * 0.24;

    const fluxAt = (phase) => {
      const d = Math.abs(phase - 0.5);
      if(d >= durFrac * 0.5) return 0;
      if(d <= (durFrac * 0.5 - ingressW)) return 1;
      const t = ((durFrac * 0.5) - d) / Math.max(0.001, ingressW);
      return 0.5 - 0.5 * Math.cos(t * Math.PI);
    };

    ctx.strokeStyle = 'rgba(137, 117, 143, 0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(0, baseLineY); ctx.lineTo(w, baseLineY); ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = '#ca7357';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for(let px = 0; px <= w; px += 2){
      const ph = px / w;
      const dip = fluxAt(ph);
      const jitter = (Math.sin(px * 0.7) * 0.6 + Math.cos(px * 1.9) * 0.4);
      const py = baseLineY + dip * (dipBottomY - baseLineY) + jitter;
      if(px === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    const curX = this.orbitPhase * w;
    const curDip = fluxAt(this.orbitPhase);
    const curY = baseLineY + curDip * (dipBottomY - baseLineY);

    ctx.strokeStyle = 'rgba(41, 38, 45, 0.35)';
    ctx.beginPath(); ctx.moveTo(curX, 0); ctx.lineTo(curX, h); ctx.stroke();

    ctx.fillStyle = curDip > 0.1 ? '#ca7357' : '#29262d';
    ctx.beginPath(); ctx.arc(curX, curY, 4, 0, Math.PI * 2); ctx.fill();

    const readoutId = this.options.readoutId;
    if(readoutId){
      const el = document.getElementById(readoutId);
      if(el){
        const stateTxt = curDip > 0.15 ? 'SEDANG TRANSIT (GERHANA)' : 'DI LUAR TRANSIT';
        el.innerHTML = `Status: <b>${stateTxt}</b> · Kedalaman: <b>${fmtNum(depthPpm, 0)} ppm</b>`;
      }
    }
  }

  _render2DFallback(){
    const c = this.fallbackCanvas;
    if(!c || !this.fallbackCtx) return;
    const ctx = this.fallbackCtx;
    const w = c.width, h = c.height;
    ctx.clearRect(0, 0, w, h);
    if(!this.phys || !this.planetData) return;

    const cx = this.cameraMode === 'compare' ? w * 0.58 : w * 0.5;
    const cy = h * 0.52;
    const zoomFactor = 2.15 / this.currentDistance;
    const r = Math.min(w, h) * 0.28 * zoomFactor;

    const grad = ctx.createRadialGradient(cx, cy, r * 0.88, cx, cy, r * 1.24);
    const hex = '#' + this.phys.atmosColor.toString(16).padStart(6, '0');
    grad.addColorStop(0, hex + '88');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(cx, cy, r * 1.24, 0, Math.PI * 2); ctx.fill();

    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
    if(this._2dTex && this._2dTex.cMap){
      const shift = ((this.clock * 18) % 512);
      ctx.drawImage(this._2dTex.cMap, -shift, 0, 512, 256, cx - r, cy - r, r * 4, r * 2);
      ctx.drawImage(this._2dTex.cMap, 512 - shift, 0, 512, 256, cx - r, cy - r, r * 4, r * 2);
    }
    const sh = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.25, r * 0.2, cx, cy, r * 1.15);
    sh.addColorStop(0, 'rgba(0,0,0,0)');
    sh.addColorStop(0.75, 'rgba(10,9,14,0.45)');
    sh.addColorStop(1, 'rgba(8,7,12,0.92)');
    ctx.fillStyle = sh;
    ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
    ctx.restore();

    if(this.cameraMode === 'compare'){
      const er = r * 0.42;
      const ex = cx - r - er * 1.6;
      ctx.fillStyle = '#3b7dc4';
      ctx.beginPath(); ctx.arc(ex, cy + r * 0.2, er, 0, Math.PI * 2); ctx.fill();
    }
  }

  _startLoop(){
    const step = () => {
      requestAnimationFrame(step);
      if(!this.stageEl || this.stageEl.offsetParent === null) return;

      this.clock += 0.012;
      this.orbitPhase = (this.orbitPhase + 0.0018) % 1.0;

      this.currentDistance += (this.targetDistance - this.currentDistance) * 0.1;
      this.currentYaw += (this.targetYaw - this.currentYaw) * 0.1;
      this.currentPitch += (this.targetPitch - this.currentPitch) * 0.1;
      if(!this.isDragging && this.cameraMode !== 'transit'){
        this.targetYaw += 0.0022;
      }

      if(this.useWebGL && this.renderer && this.scene && this.camera){
        this.planetMesh.rotation.y += 0.0032;
        this.cloudMesh.rotation.y += 0.0046;
        if(this.earthGroup.visible) this.earthMesh.rotation.y += 0.004;
        if(this.starfield) this.starfield.rotation.y += 0.0003;

        if(this.cameraMode === 'transit'){
          const theta = (this.orbitPhase - 0.5) * Math.PI * 2;
          const orbitR = 3.4;
          this.planetGroup.position.set(Math.sin(theta) * orbitR, 0, Math.cos(theta) * orbitR);
          this.camera.position.set(0, 1.35, this.currentDistance);
          this.camera.lookAt(0, 0, 0);
        } else {
          const cx = this.currentDistance * Math.sin(this.currentYaw) * Math.cos(this.currentPitch);
          const cy = this.currentDistance * Math.sin(this.currentPitch);
          const cz = this.currentDistance * Math.cos(this.currentYaw) * Math.cos(this.currentPitch);
          this.camera.position.set(cx, cy, cz);
          this.camera.lookAt(0, 0, 0);
        }

        this.renderer.render(this.scene, this.camera);
      } else {
        this._render2DFallback();
      }

      if(Math.floor(this.clock * 60) % 2 === 0){
        this._drawTransitCurve();
      }
    };
    requestAnimationFrame(step);
  }
}

let homeEngine = null;
let studioEngine = null;
let modalEngine = null;
let reportEngine = null;

function init3DEngines(){
  const homeStage = document.getElementById('home-3d-stage');
  const homeTransit = document.getElementById('home-transit-canvas');
  if(homeStage && !homeEngine){
    homeEngine = new Exoplanet3DEngine(homeStage, homeTransit, {
      initialMode: 'closeup',
      readoutId: 'home-transit-readout'
    });
  }

  const studioStage = document.getElementById('studio-3d-stage');
  const studioTransit = document.getElementById('studio-transit-canvas');
  if(studioStage && !studioEngine){
    studioEngine = new Exoplanet3DEngine(studioStage, studioTransit, {
      initialMode: 'closeup',
      readoutId: 'studio-transit-readout',
      initialPlanet: studioPlanetState
    });
  }
}

function setHome3DMode(mode, btn){
  if(btn){
    btn.parentElement.querySelectorAll('.cam-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  if(homeEngine) homeEngine.setCameraMode(mode);
}

function setStudio3DMode(mode, btn){
  if(btn){
    btn.parentElement.querySelectorAll('.cam-pill').forEach(b => {
      if(b.id !== 'studio-grid-toggle') b.classList.remove('active');
    });
    btn.classList.add('active');
  }
  if(studioEngine) studioEngine.setCameraMode(mode);
}

function toggleStudioGraticule(btn){
  if(!studioEngine) return;
  const active = studioEngine.toggleGraticule();
  if(btn) btn.classList.toggle('active', active);
}

/* ---------- Planet Lihat dekat Modal Controller ---------- */
function openPlanetCloseupModal(planetObj){
  const candidate = planetObj || currentCloseupPlanet;
  const candidateId = candidate ? String(candidate.report_id || '') : '';
  if(!candidate || !validReportId(candidateId)){
    showToast('Visualisasi 3D hanya tersedia untuk kandidat yang sudah dianalisis dan memiliki laporan tersimpan.');
    return false;
  }
  const savedRecord = getAnalyzedPlanetRows().find(row => String(row.report_id || '') === candidateId);
  if(!savedRecord){
    showToast('Objek ini belum tercatat pada daftar riwayat analisis aplikasi. Analisis kandidat terlebih dahulu.');
    return false;
  }
  const canonicalRecord = {...candidate, ...savedRecord, report_id:candidateId};
  if(!isRenderableAnalyzedPlanet(canonicalRecord)){
    showToast('Visualisasi membutuhkan radius planet dan radius bintang yang valid dari laporan analisis tersimpan.');
    return false;
  }
  modalPlanetState = {...canonicalRecord, _isAnalyzedRecord:true};
  if(validReportId(String(modalPlanetState.report_id || ''))) modalPlanetState._isAnalyzedRecord = true;
  currentCloseupPlanet = {...modalPlanetState};

  const modal = document.getElementById('planet-closeup-modal');
  if(!modal) return;
  modal.classList.add('show');
  modal.setAttribute('aria-hidden', 'false');

  const titleEl = document.getElementById('closeup-modal-title');
  if(titleEl) titleEl.textContent = (modalPlanetState.name || modalPlanetState.object_id || 'Kandidat eksoplanet') + ' — Tampilan 3D';

  const stage = document.getElementById('modal-3d-stage');
  const tCanvas = document.getElementById('modal-transit-canvas');
  if(stage && !modalEngine){
    modalEngine = new Exoplanet3DEngine(stage, tCanvas, {
      initialMode: 'closeup',
      readoutId: 'modal-transit-readout',
      initialPlanet: modalPlanetState
    });
  }
  if(modalEngine){
    if(String(modalEngine.planetData?.report_id || '') !== String(modalPlanetState.report_id || '')){
      modalEngine.setPlanet(modalPlanetState);
    }
    modalEngine.setCameraMode('closeup');
    document.querySelectorAll('#modal-3d-modes .cam-pill').forEach((b, i) => b.classList.toggle('active', i === 0));
  }

  const phys = classifyExoplanetPhysics(modalPlanetState);
  const telEl = document.getElementById('modal-closeup-telemetry');
  if(telEl){
    telEl.innerHTML =
      `<div class="closeup-tel-box"><span>Perkiraan kelompok ukuran planet</span><strong>${esc(phys.planetType)}</strong></div>` +
      `<div class="closeup-tel-box"><span>Perkiraan suhu dan kondisi termal</span><strong>${esc(phys.thermalZone)}</strong></div>` +
      `<div class="closeup-tel-box"><span>Rasio Jari-Jari (Rp/R★)</span><strong>${fmtNum(phys.radiusRatio, 4)}</strong></div>` +
      `<div class="closeup-tel-box"><span>Kedalaman Teoretis</span><strong>${fmtNum(phys.expectedDepthPpm, 0)} ppm</strong></div>`;
  }
  const sharedBanner = document.getElementById('modal-shared-banner');
  if(sharedBanner){
    if(modalPlanetState._isSharedView){
      const probTxt = (modalPlanetState.prob_planet_like !== undefined && modalPlanetState.prob_planet_like !== null && isFinite(Number(modalPlanetState.prob_planet_like)))
        ? (' · Skor dukungan untuk kelompok planet: <b>' + fmtPct(modalPlanetState.prob_planet_like, 1) + '</b>') : '';
      const ticTxt = modalPlanetState.tic_id ? (' · TIC ' + esc(modalPlanetState.tic_id)) : '';
      const noteHtml = modalPlanetState.note ? ('<div class="share-banner-note">"' + esc(modalPlanetState.note) + '"</div>') : '';
      sharedBanner.className = 'share-banner';
      sharedBanner.innerHTML =
        '<div>' +
          '<div class="share-banner-title">PLANET DIBAGIKAN' + ticTxt + '</div>' +
          '<div style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            (modalPlanetState.prediction ? renderPredBadge(modalPlanetState.prediction) : '') +
            '<span class="mono small">' + probTxt.replace(/^ · /, '') + '</span>' +
          '</div>' +
          noteHtml +
        '</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
          '<button type="button" class="btn btn-secondary btn-sm" onclick="loadSharedPlanetToAnalysis()">Muat ke Analisis</button>' +
        '</div>';
    } else {
      sharedBanner.className = 'hidden';
      sharedBanner.innerHTML = '';
    }
  }

  const notesEl = document.getElementById('modal-closeup-notes');
  if(notesEl){
    const desc = modalPlanetState.description ||
      `Objek dengan jari-jari ${fmtNum(phys.rade, 2)} R⊕ dan suhu kesetimbangan ${fmtNum(phys.eqt, 0)} K yang mengorbit bintang ${phys.starClass} setiap ${fmtNum(phys.orbper, 2)} hari.`;
    notesEl.innerHTML = `<div class="alert" style="margin-bottom:0;">${esc(desc)}</div>`;
  }
}

function closePlanetCloseupModal(){
  const modal = document.getElementById('planet-closeup-modal');
  if(!modal) return;
  modal.classList.remove('show');
  modal.setAttribute('aria-hidden', 'true');
}

function setModal3DMode(mode, btn){
  if(btn){
    btn.parentElement.querySelectorAll('.cam-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  if(modalEngine) modalEngine.setCameraMode(mode);
}

function toggleModalGraticule(btn){
  if(!modalEngine) return;
  const active = modalEngine.toggleGraticule();
  if(btn) btn.classList.toggle('active', active);
}

function openModalPlanetInSandbox(){
  closePlanetCloseupModal();
  if(!modalPlanetState || !validReportId(String(modalPlanetState.report_id || ''))){
    showToast('Hanya laporan kandidat yang tersimpan yang dapat dibuka pada simulasi 3D.');
    return false;
  }
  if(!WORKFLOW_STATE.resultsReviewed){
    showToast('Tinjau hasil analisis pada tahap 3 sebelum membuka simulasi.');
    return false;
  }
  const rows = getAnalyzedPlanetRows();
  const rowIndex = rows.findIndex(row => String(row.report_id) === String(modalPlanetState.report_id));
  if(rowIndex < 0){
    showToast('Laporan ini belum tersedia pada daftar riwayat analisis lokal.');
    return false;
  }
  return selectAnalyzedPlanet(rowIndex, rows).then(loaded => loaded ? switchPage('studio') : false);
}

/* ---------- Galeri khusus planet yang benar-benar telah dianalisis ---------- */
function renderStudioSpecimens(){
  const grid = document.getElementById('studio-specimen-grid');
  if(!grid) return;
  const rows = getAnalyzedPlanetRows();
  if(!rows.length){
    grid.innerHTML = '<div class="empty">Belum ada kandidat yang dianalisis. Selesaikan tahap input dan jalankan pemeriksaan terlebih dahulu. Hanya laporan tersimpan yang akan muncul di daftar ini.</div>';
    if(studioPlanetState && !validReportId(String(studioPlanetState.report_id || ''))) studioPlanetState = null;
    updateWorkflowLocks();
    return;
  }
  grid.innerHTML = rows.map((row, idx) => {
    const reportId = String(row.report_id || '');
    const active = studioPlanetState && studioPlanetState.report_id === reportId ? ' active' : '';
    const name = row.identifier || row.object_id || row.name || (row.tic_id ? 'TIC ' + row.tic_id : 'Kandidat tersimpan');
    const result = row.prediction || 'Sudah dianalisis';
    const period = row.pl_orbper !== null && row.pl_orbper !== undefined ? fmtNum(row.pl_orbper, 2) + ' hari' : 'periode —';
    const radius = row.pl_rade !== null && row.pl_rade !== undefined ? fmtNum(row.pl_rade, 2) + ' R⊕' : 'radius —';
    const stamp = row.timestamp ? fmtDateTime(row.timestamp) : 'Waktu tidak tersedia';
    return `<button type="button" class="specimen-card${active}" onclick="selectAnalyzedPlanet(${idx})" aria-label="Muat hasil analisis ${esc(name)}">` +
      `<div class="sp-code">HASIL ANALISIS · ${esc(stamp)}</div>` +
      `<div class="sp-name">${esc(name)}</div>` +
      `<div class="sp-meta">${esc(result)} · ${radius} · ${period}</div>` +
    `</button>`;
  }).join('');
  updateWorkflowLocks();
}

async function selectAnalyzedPlanet(index, sourceRows){
  const rows = Array.isArray(sourceRows) ? sourceRows : getAnalyzedPlanetRows();
  const requestedRow = rows[index];
  if(!requestedRow || !validReportId(String(requestedRow.report_id || ''))){
    showToast('Objek ini tidak memiliki laporan analisis tersimpan sehingga tidak dapat dimuat ke visualisasi.');
    return false;
  }
  const row = getAnalyzedPlanetRows().find(item => String(item.report_id || '') === String(requestedRow.report_id));
  if(!row){
    showToast('Objek ini tidak tercatat dalam daftar riwayat analisis aplikasi.');
    return false;
  }
  const token = ++_studioSelectionToken;
  showLoading('Memuat laporan kandidat yang telah dianalisis…');
  try{
    const report = await api(API.downloadReport + '?report_id=' + encodeURIComponent(row.report_id));
    if(token !== _studioSelectionToken) return false;
    const r = report.report || report;
    const obj = r.object || {};
    const model = r.model || {};
    const input = r.input_measurements || {};
    const preprocessing = r.preprocessing || {};
    const imputed = preprocessing.imputed_values || {};
    const values = {};
    Object.keys(input).forEach(key => {
      const entry = input[key];
      const value = entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry,'value') ? entry.value : entry;
      values[key] = (value === null || value === undefined || value === '') && imputed[key] !== undefined ? Number(imputed[key]) : value;
    });
    const planet = {
      ...row, ...values,
      name: obj.identifier || row.identifier || row.object_id || 'Kandidat dianalisis',
      object_id: obj.identifier || row.identifier || row.object_id || 'Kandidat dianalisis',
      identifier: obj.identifier || row.identifier || row.object_id || 'Kandidat dianalisis',
      tic_id: obj.tic_id || row.tic_id || '',
      report_id: String(row.report_id),
      prediction: model.prediction || row.prediction || '',
      probability_planet: model.probability_estimates?.planet_like ?? row.prob_planet_like ?? null,
      _isAnalyzedRecord: true
    };
    const hasPlanetRadius = planet.pl_rade !== null && planet.pl_rade !== undefined && Number.isFinite(Number(planet.pl_rade)) && Number(planet.pl_rade) > 0;
    const hasStarRadius = planet.st_rad !== null && planet.st_rad !== undefined && Number.isFinite(Number(planet.st_rad)) && Number(planet.st_rad) > 0;
    if(!hasPlanetRadius || !hasStarRadius){
      showToast('Laporan ini belum memiliki radius planet dan radius bintang yang diperlukan untuk visualisasi transit 3D. Pilih kandidat lain dengan parameter tersebut.');
      return false;
    }
    if(!loadPlanetIntoStudio(planet)) return false;
    renderStudioSpecimens();
    return true;
  }catch(error){
    showToast('Laporan analisis tidak dapat dimuat: ' + error.message);
    return false;
  }finally{
    hideLoading();
  }
}

function loadPlanetIntoStudio(p){
  if(!p || !validReportId(String(p.report_id || ''))){
    showToast('Simulasi hanya menerima objek yang memiliki laporan analisis tersimpan.');
    return false;
  }
  const savedRecord = getAnalyzedPlanetRows().find(row => String(row.report_id || '') === String(p.report_id));
  if(!savedRecord){
    showToast('Objek ini tidak tercatat dalam daftar riwayat analisis aplikasi.');
    return false;
  }
  p = {...p, ...savedRecord, _isAnalyzedRecord:true};
  const radiusValid = p.pl_rade !== null && p.pl_rade !== undefined && Number.isFinite(Number(p.pl_rade)) && Number(p.pl_rade) > 0;
  const starRadiusValid = p.st_rad !== null && p.st_rad !== undefined && Number.isFinite(Number(p.st_rad)) && Number(p.st_rad) > 0;
  if(!radiusValid || !starRadiusValid){
    showToast('Visualisasi membutuhkan radius planet dan radius bintang yang valid pada laporan tersimpan.');
    return false;
  }
  studioPlanetState = {...p};
  currentCloseupPlanet = {...p};
  const rEl = document.getElementById('sb-rade');
  const eEl = document.getElementById('sb-eqt');
  const srEl = document.getElementById('sb-strad');
  const stEl = document.getElementById('sb-steff');
  const opEl = document.getElementById('sb-orbper');

  if(rEl) rEl.value = Number(p.pl_rade) || 1.0;
  if(eEl) eEl.value = Number(p.pl_eqt) || 300;
  if(srEl) srEl.value = Number(p.st_rad) || 1.0;
  if(stEl) stEl.value = Number(p.st_teff) || 5778;
  if(opEl) opEl.value = Number(p.pl_orbper) || 10.0;

  onSandboxSliderChange(p.name || p.object_id);
  updateWorkflowLocks();
  return true;
}

function onSandboxSliderChange(customName){
  if(!studioPlanetState || !studioPlanetState._isAnalyzedRecord || !validReportId(String(studioPlanetState.report_id || ''))) return;
  const rade = Number(document.getElementById('sb-rade')?.value || 1.0);
  const eqt = Number(document.getElementById('sb-eqt')?.value || 300);
  const strad = Number(document.getElementById('sb-strad')?.value || 1.0);
  const steff = Number(document.getElementById('sb-steff')?.value || 5778);
  const orbper = Number(document.getElementById('sb-orbper')?.value || 10.0);

  document.getElementById('val-sb-rade').textContent = fmtNum(rade, 2) + ' R⊕';
  document.getElementById('val-sb-eqt').textContent = fmtNum(eqt, 0) + ' K';
  document.getElementById('val-sb-strad').textContent = fmtNum(strad, 2) + ' R☉';
  document.getElementById('val-sb-steff').textContent = fmtNum(steff, 0) + ' K';
  document.getElementById('val-sb-orbper').textContent = fmtNum(orbper, 1) + ' hari';

  const ratio = (rade * 6371) / (strad * 695700);
  const depthPpm = ratio * ratio * 1e6;

  studioPlanetState = {
    ...studioPlanetState,
    name: customName || studioPlanetState.name || 'Contoh Kustom Lab',
    pl_rade: rade,
    pl_eqt: eqt,
    st_rad: strad,
    st_teff: steff,
    pl_orbper: orbper,
    pl_trandep: depthPpm,
    pl_trandurh: Math.max(0.6, Math.min(orbper * 3.0, 2.2))
  };
  currentCloseupPlanet = {...studioPlanetState};

  const phys = classifyExoplanetPhysics(studioPlanetState);
  const titleEl = document.getElementById('studio-active-title');
  if(titleEl) titleEl.textContent = `${studioPlanetState.name} · ${phys.thermalZone}`;

  if(studioEngine) studioEngine.setPlanet(studioPlanetState);
  if(homeEngine) homeEngine.setPlanet(studioPlanetState);

  const physicsBox = document.getElementById('studio-physics-readout');
  if(physicsBox){
    const transitEase = depthPpm >= 5000
      ? 'Kedalaman geometri relatif besar pada skala contoh ini.'
      : (depthPpm >= 500
          ? 'Kedalaman geometri berada pada rentang menengah pada skala contoh ini.'
          : 'Kedalaman geometri relatif kecil pada skala contoh ini.');

    physicsBox.innerHTML =
      `<div class="kv"><span>Kelompok ukuran (perkiraan)</span><span>${esc(phys.planetType)}</span></div>` +
      `<div class="kv"><span>Perkiraan suhu dan kondisi termal &amp; Permukaan</span><span>${esc(phys.thermalZone)}</span></div>` +
      `<div class="kv"><span>Tipe Spektral Bintang</span><span>${esc(phys.starClass)}</span></div>` +
      `<div class="kv"><span>Rasio Jari-Jari (R<sub>p</sub> / R<sub>★</sub>)</span><span>${fmtNum(ratio, 4)}</span></div>` +
      `<div class="kv"><span>Kedalaman transit (ΔF)</span><span>${fmtNum(depthPpm, 1)} ppm (${fmtNum(depthPpm/10000, 3)}%)</span></div>` +
      `<div class="formula-box" style="margin-top:14px;">` +
        `<b>Catatan model:</b> ${esc(transitEase)}` +
      `</div>`;
  }
}

function sendStudioPlanetToForm(){
  if(!studioPlanetState || !studioPlanetState._isAnalyzedRecord){
    showToast('Pilih hasil analisis tersimpan terlebih dahulu.');
    return;
  }
  fillFormValues(studioPlanetState);
  switchPage('analysis'); if(typeof switchInputMethod==='function') switchInputMethod('manual');
  showToast('Angka dari simulasi 3D sudah dimasukkan ke formulir.');
}

/* ---------- Form Preset & 3D Preview Helpers ---------- */
function fillFormValues(p){
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if(el) el.value = (v !== undefined && v !== null) ? v : '';
  };
  setVal('in-object_id', p.name || p.object_id || '');
  setVal('in-tic_id', p.tic_id || '');
  setVal('in-pl_orbper', p.pl_orbper);
  setVal('in-pl_trandurh', p.pl_trandurh);
  setVal('in-pl_trandep', p.pl_trandep);
  setVal('in-pl_rade', p.pl_rade);
  setVal('in-pl_insol', p.pl_insol);
  setVal('in-pl_eqt', p.pl_eqt);
  setVal('in-st_tmag', p.st_tmag);
  setVal('in-st_dist', p.st_dist);
  setVal('in-st_teff', p.st_teff);
  setVal('in-st_logg', p.st_logg);
  setVal('in-st_rad', p.st_rad);
}

function applyPresetToForm(key){
  const sp = EXOPLANET_SPECIMENS[key];
  if(!sp) return;
  fillFormValues(sp);
  currentCloseupPlanet = {...sp};
  showToast('Contoh ' + sp.name + ' sudah dimasukkan ke formulir.');
}

function readFormAsPlanet(){
  const g = id => {
    const el = document.getElementById(id);
    return el && el.value.trim() !== '' ? el.value.trim() : null;
  };
  return {
    name: g('in-object_id') || 'Kandidat Formulir',
    object_id: g('in-object_id') || 'Kandidat Formulir',
    tic_id: g('in-tic_id'),
    pl_orbper: g('in-pl_orbper') ? Number(g('in-pl_orbper')) : 5.2,
    pl_trandurh: g('in-pl_trandurh') ? Number(g('in-pl_trandurh')) : 2.1,
    pl_trandep: g('in-pl_trandep') ? Number(g('in-pl_trandep')) : 2400,
    pl_rade: g('in-pl_rade') ? Number(g('in-pl_rade')) : 1.4,
    pl_insol: g('in-pl_insol') ? Number(g('in-pl_insol')) : 4.5,
    pl_eqt: g('in-pl_eqt') ? Number(g('in-pl_eqt')) : 420,
    st_tmag: g('in-st_tmag') ? Number(g('in-st_tmag')) : 10.5,
    st_dist: g('in-st_dist') ? Number(g('in-st_dist')) : 95.0,
    st_teff: g('in-st_teff') ? Number(g('in-st_teff')) : 5600,
    st_logg: g('in-st_logg') ? Number(g('in-st_logg')) : 4.4,
    st_rad: g('in-st_rad') ? Number(g('in-st_rad')) : 0.98
  };
}

function previewFormIn3D(){
  showToast('Formulir belum menjadi hasil analisis. Jalankan pemeriksaan kandidat terlebih dahulu untuk membuka visualisasi 3D.');
}

/* ---------- Subtle 3D Paper Card Tilt Interaction ---------- */
function initPaperCardTilt(){
  document.querySelectorAll('.tilt-card').forEach(card => {
    card.addEventListener('mousemove', e => {
      const rect = card.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width - 0.5;
      const y = (e.clientY - rect.top) / rect.height - 0.5;
      card.style.transform = `perspective(900px) rotateX(${(-y * 4).toFixed(2)}deg) rotateY(${(x * 4).toFixed(2)}deg) translateY(-2px)`;
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = '';
    });
  });
}

/* ---------- API ---------- */
function localizeError(message){
  let msg = String(message || 'Terjadi kesalahan yang tidak diketahui.');
  const rules = [
    [/No trained model is available[^.]*\.?/i, 'Model belum siap digunakan. Kembali ke tahap Data &amp; model, lalu pilih Perbarui data &amp; model untuk mengambil data dan melatih model.'],
    [/At least one physical measurement is required for prediction\.?/i, 'Masukkan setidaknya satu parameter pengukuran fisik untuk menjalankan analisis.'],
    [/No CSV file was uploaded\.?/i, 'Berkas CSV belum dipilih atau belum berhasil diunggah.'],
    [/The uploaded CSV contains no rows\.?/i, 'Berkas CSV tidak berisi baris data.'],
    [/Could not read CSV:/i, 'Berkas CSV tidak dapat dibaca:'],
    [/CSV must contain at least one recognized measurement column/i, 'CSV harus memiliki setidaknya satu kolom parameter pengukuran yang dikenali, misalnya pl_orbper atau pl_trandep.'],
    [/The disposition column is not required and is not used for prediction\.?/i, 'Kolom status katalog tidak wajib dan tidak digunakan untuk prediksi.'],
    [/No CSV rows contained enough measurements for prediction\.?/i, 'Tidak ada baris CSV yang memiliki parameter pengukuran yang cukup untuk dianalisis.'],
    [/A NASA refresh\/training operation is already in progress\.?/i, 'Pembaruan data atau pelatihan model sedang berlangsung. Tunggu hingga proses selesai.'],
    [/NASA refresh or model training failed:/i, 'Data dari NASA atau proses pelatihan model belum berhasil:'],
    [/Prediction failed:/i, 'Pemeriksaan kandidat belum berhasil:'],
    [/CSV prediction failed:/i, 'Pemeriksaan CSV belum berhasil:'],
    [/History fetch failed:/i, 'Riwayat belum bisa dimuat:'],
    [/History clear failed:/i, 'Riwayat belum bisa dihapus:'],
  ];
  for(const [pattern, replacement] of rules){
    if(pattern.test(msg)) msg = msg.replace(pattern, replacement);
  }
  return msg;
}

async function api(path, opts){
  const r = await fetch(path, opts || {});
  const ct = r.headers.get('content-type') || '';
  if(!r.ok){
    let msg = 'Permintaan gagal (HTTP ' + r.status + ').';
    try{
      if(ct.indexOf('application/json') !== -1){
        const payload = await r.json();
        msg = payload.error || payload.message || msg;
      }else{
        const body = await r.text();
        if(body) msg = body;
      }
    }catch(_){}
    throw new Error(localizeError(msg));
  }
  if(ct.indexOf('application/json') !== -1) return r.json();
  return r.text();
}

/* ---------- UI helpers ---------- */
function showLoading(label){
  const ov = document.getElementById('loading-overlay');
  const lbl = document.getElementById('loading-label');
  if(lbl) lbl.textContent = label || 'Memproses…';
  if(ov) ov.classList.add('show');
}
function hideLoading(){
  const ov = document.getElementById('loading-overlay');
  if(ov) ov.classList.remove('show');
}
function showToast(msg){
  const t = document.getElementById('toast');
  if(!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.remove('show'), 3200);
}
/* ---------- Four-stage workflow navigation ---------- */
function setJourneyStep(stepName){
  document.querySelectorAll('.journey-step[data-step-page]').forEach(step => {
    step.classList.toggle('active', step.dataset.stepPage === stepName);
  });
}

function switchPage(name){
  const mapped = name;
  if(!['archive','analysis','results','studio'].includes(mapped)) return false;
  if(!workflowPermission(mapped)){
    showToast(workflowLockMessage(mapped));
    updateWorkflowLocks();
    return false;
  }

  document.querySelectorAll('.page').forEach(page => page.classList.remove('active'));
  const page = document.getElementById('page-' + mapped);
  if(!page) return false;
  page.classList.add('active');
  setJourneyStep(mapped);
  updateWorkflowLocks();

  document.body.scrollTop = 0;
  document.documentElement.scrollTop = 0;
  document.body.scrollTo({top:0, behavior:'auto'});
  document.documentElement.scrollTo({top:0, behavior:'auto'});
  window.scrollTo({top:0, behavior:'auto'});

  if(mapped === 'studio'){
    renderStudioSpecimens();
    if(!studioPlanetState || !studioPlanetState._isAnalyzedRecord){
      showToast('Pilih satu objek dari daftar hasil analisis untuk memuat visualisasi 3D.');
    }
    init3DEngines();
    if(studioPlanetState && studioEngine &&
       String(studioEngine.planetData?.report_id || '') !== String(studioPlanetState.report_id || '')){
      studioEngine.setPlanet(studioPlanetState);
    }
    if(studioPlanetState) onSandboxSliderChange();
    setTimeout(() => { if(studioEngine) studioEngine._onResize(); }, 50);
  }
  if(mapped === 'archive') setTimeout(() => { if(homeEngine) homeEngine._onResize(); }, 50);
  if(mapped === 'results'){
    setTimeout(() => {
      const target = document.getElementById('result-section');
      if(target) target.scrollIntoView({behavior:'smooth', block:'start'});
    }, 60);
  }
  return true;
}

function completeResultsReview(){
  if(!WORKFLOW_STATE.analysisComplete || !WORKFLOW_STATE.currentReportId){
    showToast('Belum ada laporan analisis yang dapat ditinjau.');
    return false;
  }
  WORKFLOW_STATE.resultsReviewed = true;
  try{ localStorage.setItem(WORKFLOW_REVIEW_KEY, WORKFLOW_STATE.currentReportId); }catch(_){}
  updateWorkflowLocks();
  showToast('Tahap hasil selesai ditinjau. Tahap visualisasi 3D sekarang terbuka.');
  return openReportPlanetStudio();
}

function completeDataReview(){
  if(!WORKFLOW_STATE.dataReady || !WORKFLOW_STATE.dataSignature){
    showToast('Tahap 1 belum dapat diselesaikan. Pastikan snapshot NASA dan model Random Forest sudah siap.');
    return false;
  }
  try{ localStorage.setItem(WORKFLOW_DATA_REVIEW_KEY, WORKFLOW_STATE.dataSignature); }catch(_){}
  WORKFLOW_STATE.dataReviewed = true;
  updateWorkflowLocks();
  showToast('Tahap 1 selesai. Tahap input kandidat sekarang terbuka.');
  return switchPage('analysis');
}

function switchInputMethod(method){
  document.querySelectorAll('.method-tab[data-method]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.method === method);
  });
  document.querySelectorAll('.method-pane').forEach(pane => {
    pane.classList.toggle('active', pane.id === 'method-pane-' + method);
  });
}

function fillDemoTICs(){
  const ta = document.getElementById('tic-input');
  if(ta){
    ta.value = '25155310\n307210830\n260128333';
    ta.focus();
    showToast('Tiga nomor TIC contoh sudah diisi. Tekan Cari data untuk melanjutkan.');
  }
}

function downloadSampleCSV(){
  const sample = [
    'object_id,tic_id,pl_orbper,pl_trandurh,pl_trandep,pl_rade,pl_insol,pl_eqt,st_tmag,st_dist,st_teff,st_logg,st_rad,actual_disposition',
    'TRAPPIST-1e,278892590,6.101,0.95,5180,0.92,0.66,251,14.0,12.43,2566,5.24,0.12,',
    'WASP-12b,86396382,1.091,3.01,14200,19.9,4300,2580,11.1,427,6360,4.16,1.66,',
    'GJ 1214b,467929202,1.580,0.87,13500,2.74,16.4,596,12.1,14.65,3026,4.99,0.22,'
  ].join('\n');
  const blob = new Blob([sample], {type:'text/csv;charset=utf-8;'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'contoh_kandidat_eksoplanet.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Contoh berkas CSV berhasil diunduh.');
}

/* ---------- Server time ---------- */
let _serverTick = null;
let _serverBase = null;
let _serverBaseLocal = null;
function updateServerTime(raw){
  const el = document.getElementById('server-time');
  if(!el) return;
  let base;
  if(raw){
    const t = new Date(raw);
    base = isNaN(t) ? new Date() : t;
  } else {
    base = new Date();
  }
  _serverBase = base.getTime();
  _serverBaseLocal = Date.now();
  el.textContent = fmtDateTime(base);
  if(_serverTick) clearInterval(_serverTick);
  _serverTick = setInterval(() => {
    if(_serverBase == null) return;
    const d = new Date(_serverBase + (Date.now() - _serverBaseLocal));
    const tEl = document.getElementById('server-time');
    if(tEl) tEl.textContent = fmtDateTime(d);
  }, 1000);
}

/* ---------- Status ---------- */
async function loadStatus(){
  try{
    const data = await api(API.status);
    renderStatus(data);
    return data;
  }catch(e){
    const err = document.getElementById('archive-error');
    if(err) err.innerHTML = '<div class="alert alert-error">Status aplikasi belum bisa dimuat: ' + esc(e.message) + '</div>';
    document.getElementById('topbar-status-text').textContent = 'Tidak terhubung';
    document.getElementById('topbar-dot').className = 'status-dot err';
    throw e;
  }
}



/* ---------- Status + Plain-Language Readiness Banner ---------- */
function renderStatus(data){
  const err = document.getElementById('archive-error');
  if(err) err.innerHTML = '';

  const archive = data.archive || {};
  const model = data.model || {};
  const counts = data.counts || data.stats || {};

  const toi = pick(archive,'toi_records') ??
    pick(counts,'toi','toi_count') ?? pick(data,'toi','toi_count') ?? 0;
  const ref = pick(archive,'reference_records') ??
    pick(counts,'confirmed','confirmed_planets','ref','reference') ??
    pick(data,'confirmed','confirmed_planets','ref') ?? 0;
  const training = pick(model,'n_training_records','training_samples','n_samples') ??
    pick(data,'training_samples','training') ??
    pick(counts,'training','training_samples') ?? 0;

  const toiEl = document.getElementById('stat-toi');
  const refEl = document.getElementById('stat-ref');
  const trainingEl = document.getElementById('stat-training');
  if(toiEl) toiEl.textContent = fmtNum(toi, 0);
  if(refEl) refEl.textContent = fmtNum(ref, 0);
  if(trainingEl) trainingEl.textContent = fmtNum(training, 0);

  const ready = Boolean(
    pick(model,'ready','trained','loaded') ??
    pick(data,'model_ready','ready') ??
    (training > 0)
  );
  WORKFLOW_STATE.dataReady = Boolean(ready && Number(training) > 0 && Number(toi) > 0);
  const modelSignature = String(
    pick(model,'model_version','version') || pick(model,'trained_at') ||
    pick(model,'training_snapshot') || pick(data,'model_version') || 'model-ready'
  );
  const previousModelSignature = WORKFLOW_STATE.dataSignature;
  if(previousModelSignature && previousModelSignature !== modelSignature){
    // A newly trained model starts a fresh sequence; old analysis reports remain in history
    // but cannot silently satisfy the new model's workflow checkpoints.
    WORKFLOW_STATE.analysisComplete = false;
    WORKFLOW_STATE.resultsReviewed = false;
    WORKFLOW_STATE.currentReportId = null;
    studioPlanetState = null;
    currentCloseupPlanet = null;
    if(studioEngine) studioEngine.clearPlanet();
    if(modalEngine) modalEngine.clearPlanet();
    closePlanetCloseupModal();
    try{ localStorage.removeItem(WORKFLOW_REVIEW_KEY); }catch(_){}
  }
  WORKFLOW_STATE.dataSignature = modelSignature;
  let savedDataSignature = '';
  try{ savedDataSignature = localStorage.getItem(WORKFLOW_DATA_REVIEW_KEY) || ''; }catch(_){}
  WORKFLOW_STATE.dataReviewed = Boolean(WORKFLOW_STATE.dataReady && savedDataSignature === modelSignature);
  const modelName = pick(model,'name','algorithm','type') || 'Random Forest';
  const version = pick(data,'version','app_version') || pick(model,'version') || '1.0';
  const serverTime = pick(data,'server_time','timestamp','now');
  updateServerTime(serverTime);

  const statModel = document.getElementById('stat-model');
  if(statModel) statModel.textContent = ready ? 'Siap digunakan' : 'Belum siap';

  const eyeVer = document.getElementById('page-eyebrow-version');
  if(eyeVer) eyeVer.textContent = '· Versi ' + version;

  const statusText = ready ? 'Model siap dipakai' : 'Model belum siap';
  const tbText = document.getElementById('topbar-status-text');
  const tbDot = document.getElementById('topbar-dot');
  if(tbText) tbText.textContent = statusText;
  if(tbDot) tbDot.className = 'status-dot ' + (ready ? 'ok' : 'err');

  const flowData = document.getElementById('flow-data-status');
  const flowTOI = document.getElementById('flow-toi-count');
  const flowModel = document.getElementById('flow-model-status');
  const flowTraining = document.getElementById('flow-training-count');
  const stepOneInfo = document.getElementById('step1-completion-info');
  if(stepOneInfo) stepOneInfo.textContent = WORKFLOW_STATE.dataReady && WORKFLOW_STATE.dataReviewed
    ? 'Tahap 1 selesai · Snapshot dan model siap, statistik serta metode telah ditinjau.'
    : (WORKFLOW_STATE.dataReady
      ? 'Snapshot dan model tersedia. Tinjau statistik dataset, evaluasi model, dan alur algoritma, lalu tandai tahap 1 selesai.'
      : 'Tahap 1 belum selesai · Perbarui data dan latih model terlebih dahulu.');
  if(flowData) flowData.textContent = toi > 0 ? 'SNAPSHOT TERSEDIA' : 'DATA BELUM TERSEDIA';
  if(flowTOI) flowTOI.textContent = fmtNum(toi, 0) + ' TOI records';
  if(flowModel) flowModel.textContent = ready ? 'MODEL SIAP' : 'MENUNGGU TRAINING';
  if(flowTraining) flowTraining.textContent = fmtNum(training, 0) + ' data berlabel';

  // Update Readiness Hero Card in Plain Indonesian
  const hero = document.getElementById('readiness-hero');
  const rTag = document.getElementById('readiness-tag');
  const rTitle = document.getElementById('readiness-title');
  const rDesc = document.getElementById('readiness-desc');
  const rCta = document.getElementById('readiness-cta');
  if(hero && rTag && rTitle && rDesc && rCta){
    if(ready && WORKFLOW_STATE.dataReady){
      hero.className = 'readiness-hero ready';
      rTag.textContent = 'Status: Siap digunakan';
      rTitle.textContent = 'Data sudah tersedia dan model siap digunakan';
      rDesc.innerHTML = 'Model <b>' + esc(modelName) + '</b> telah dilatih menggunakan <b>' + fmtNum(training, 0) + '</b> contoh berlabel. Snapshot yang tersedia mencakup <b>' + fmtNum(toi, 0) + '</b> objek TOI. Tinjau statistik dataset, metrik evaluasi, dan alur algoritma di tahap ini; setelah itu tandai tahap 1 selesai untuk membuka input kandidat.';
      rCta.innerHTML = (WORKFLOW_STATE.dataReviewed
        ? '<button id="complete-data-step-btn" class="btn btn-accent-3d" type="button" onclick="switchPage(\'analysis\')">Tahap 1 selesai ✓ · Lanjut ke input kandidat →</button>'
        : '<button id="complete-data-step-btn" class="btn btn-accent-3d" type="button" onclick="completeDataReview()">Saya sudah meninjau data dan model · Selesaikan tahap 1 →</button>') +
                       '<button class="btn btn-secondary" type="button" onclick="refreshNASA()">Perbarui data dan model</button>';
    } else {
      hero.className = 'readiness-hero needs-data';
      rTag.textContent = 'Status: Belum siap';
      rTitle.textContent = 'Model belum siap digunakan';
      rDesc.innerHTML = 'Tekan <b>Perbarui data &amp; model</b> untuk mengambil snapshot NASA, membersihkan data, menjalankan validasi silang, dan melatih model. Setelah model siap, masukkan kandidat dan baca seluruh hasil statistik serta fisika. <b>Visualisasi 3D tersedia pada tahap terakhir.</b>';
      rCta.innerHTML = '<button class="btn btn-primary" type="button" onclick="refreshNASA()">Ambil data dan siapkan model</button>' +
                       '<button class="btn btn-secondary" type="button" onclick="runDiagnostic()">Periksa koneksi ke NASA</button>';
    }
  }

  const lastErr = pick(data,'last_error') || pick(model,'last_error');
  if(lastErr && err){
    err.innerHTML = '<div class="alert alert-warn"><b>Catatan aplikasi:</b> ' + esc(lastErr) + '</div>';
  }

  const metrics = pick(model,'metrics','evaluation') || pick(data,'metrics','evaluation');
  if(metrics && typeof metrics === 'object'){
    renderMetrics(metrics);
    const cm = pick(metrics,'confusion_matrix') || pick(model,'confusion_matrix');
    renderConfusion(cm);
  } else {
    const mg = document.getElementById('metrics-grid');
    if(mg) mg.innerHTML = '<div class="empty">Laporan evaluasi belum tersedia. Klik <b>Perbarui data &amp; model</b> untuk menyiapkan data dan menjalankan pelatihan model.</div>';
    renderConfusion(null);
  }

  const imps = pick(model,'feature_importances','importances') || pick(data,'feature_importances');
  renderImportances(imps);

  const cl = pick(model,'clustering','hierarchical_clustering') || pick(data,'clustering');
  renderClustering(cl);

  const refSummary = pick(archive,'reference_summary') || pick(data,'reference_summary','reference');
  renderReference(refSummary);
  renderDatasetStatistics(data.dataset || {}, model);
  loadDatasetPreview('toi');
  updateWorkflowLocks();
}

/* ---------- Inspectable NASA dataset records ---------- */
async function loadDatasetPreview(kind='toi', button=null){
  const meta = document.getElementById('dataset-preview-meta');
  const table = document.getElementById('dataset-preview-table');
  const note = document.getElementById('dataset-preview-note');
  const download = document.getElementById('dataset-preview-download');
  if(!table) return;
  if(meta) meta.textContent = 'Mengambil contoh record dari snapshot aktif…';
  table.innerHTML = '<div class="empty">Membaca record dataset…</div>';
  document.querySelectorAll('#dataset-record-preview-section button').forEach(b => b.classList.remove('active'));
  if(button) button.classList.add('active');
  try{
    const data = await api('/api/dataset/preview?kind=' + encodeURIComponent(kind) + '&limit=20');
    if(download) download.href = '/api/dataset/download?kind=' + encodeURIComponent(kind);
    const columns = Array.isArray(data.columns) ? data.columns : [];
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if(meta) meta.innerHTML = '<b>' + esc(data.title || 'Dataset') + '</b><span>' + fmtNum(data.shown_records || 0,0) + ' dari ' + fmtNum(data.total_records || 0,0) + ' record ditampilkan · ' + esc(data.timestamp || 'Snapshot belum memiliki waktu') + '</span>';
    if(!rows.length || !columns.length){
      table.innerHTML = '<div class="empty">' + esc(data.note || 'Belum ada data. Ambil data NASA terlebih dahulu.') + '</div>';
    } else {
      const value = v => {
        if(v === null || v === undefined || v === '') return '—';
        if(typeof v === 'number') return fmtNum(v, Math.abs(v) < 1 && v !== 0 ? 5 : 3);
        return String(v);
      };
      table.innerHTML = '<table class="data"><thead><tr>' + columns.map(c => '<th>' + esc(c) + '</th>').join('') + '</tr></thead><tbody>' +
        rows.map(row => '<tr>' + columns.map(c => '<td class="mono small">' + esc(value(row[c])) + '</td>').join('') + '</tr>').join('') +
        '</tbody></table>';
    }
    if(note) note.textContent = (data.note || '') + ' Sumber: ' + (data.source || 'snapshot aktif') + '. Menampilkan maksimal 20 record pertama; tabel ini merupakan pratinjau data yang sedang digunakan.';
  }catch(e){
    if(meta) meta.textContent = 'Pratinjau belum dapat dimuat.';
    table.innerHTML = '<div class="alert alert-warn">' + esc(e.message) + '</div>';
  }
}

/* ---------- Dataset statistics: disposition distribution and feature coverage ---------- */
function renderDatasetStatistics(dataset, model){
  const summaryEl = document.getElementById('dataset-summary-grid');
  const labelsEl = document.getElementById('dataset-label-chart');
  const totalEl = document.getElementById('dataset-label-total');
  const qualityEl = document.getElementById('dataset-feature-quality');
  if(!dataset) dataset = {};

  const total = Number(dataset.total_records || 0);
  const labeled = Number(dataset.labeled_records || (dataset.binary_training_counts ?
    Number(dataset.binary_training_counts.planet_like || 0) + Number(dataset.binary_training_counts.false_positive_like || 0) : 0));
  const excluded = Number(dataset.excluded_records || Math.max(0, total - labeled));
  const groups = Number(dataset.host_groups || model.n_groups || 0);
  if(summaryEl){
    const binaryCounts = dataset.binary_training_counts || {};
    const items = [
      ['Total record TOI', total],
      ['Record berlabel', labeled],
      ['Record dikecualikan', excluded],
      ['Grup host/TIC', groups],
      ['Training planet-like (CP/KP)', Number(binaryCounts.planet_like || 0)],
      ['Training false-positive-like (FP/FA)', Number(binaryCounts.false_positive_like || 0)]
    ];
    summaryEl.innerHTML = items.map(([label, value]) =>
      '<div class="dataset-summary-item"><span>' + esc(label) + '</span><b>' + fmtNum(value,0) + '</b></div>'
    ).join('');
  }

  const disposition = dataset.original_disposition_counts || {};
  const entries = Object.entries(disposition).filter(([,v]) => Number(v) > 0).sort((a,b) => Number(b[1])-Number(a[1]));
  const labelTotal = entries.reduce((sum, [,v]) => sum + Number(v || 0), 0);
  if(totalEl) totalEl.textContent = fmtNum(labelTotal,0) + ' record';
  if(labelsEl){
    if(!entries.length){
      labelsEl.innerHTML = '<div class="empty">Distribusi label belum tersedia. Perbarui snapshot NASA terlebih dahulu.</div>';
    } else {
      const max = Math.max(...entries.map(([,v]) => Number(v)), 1);
      labelsEl.innerHTML = entries.slice(0,12).map(([label,value],index) => {
        const pct = labelTotal ? Number(value) / labelTotal * 100 : 0;
        const cls = ['','alt','green'][index % 3];
        return '<div class="dist-row"><span class="dist-label" title="' + esc(label) + '">' + esc(label) + '</span>' +
          '<div class="dist-track"><i class="dist-fill ' + cls + '" style="width:' + (Number(value)/max*100).toFixed(1) + '%"></i></div>' +
          '<span class="dist-value">' + fmtNum(value,0) + ' · ' + fmtPct(pct/100,1) + '</span></div>';
      }).join('');
    }
  }

  const stats = Array.isArray(dataset.feature_statistics) ? dataset.feature_statistics : [];
  const descriptiveEl = document.getElementById('dataset-feature-statistics');
  if(qualityEl){
    if(!stats.length){
      qualityEl.innerHTML = '<div class="empty">Statistik kelengkapan fitur belum tersedia.</div>';
    } else {
      const coverageRows = stats.map(item => {
        const coverage = Math.max(0, Math.min(1, Number(item.coverage || 0)));
        return '<div class="feature-quality-row">' +
          '<span class="feature-quality-label" title="' + esc(item.feature) + '">' + esc(humanFeatureName(item.feature)) + '</span>' +
          '<div class="feature-quality-track"><i style="width:' + (coverage*100).toFixed(1) + '%"></i></div>' +
          '<span class="feature-quality-value">' + fmtPct(coverage,0) + '</span>' +
        '</div>';
      }).join('');
      qualityEl.innerHTML = coverageRows;
    }
  }

  if(descriptiveEl){
    if(!stats.length){
      descriptiveEl.innerHTML = '<div class="empty">Statistik deskriptif belum tersedia. Perbarui snapshot NASA untuk menghitung ringkasan fitur.</div>';
    } else {
      const statValue = value => {
        if(value === undefined || value === null || value === '') return '—';
        const n = Number(value);
        if(!isFinite(n)) return '—';
        if(n !== 0 && (Math.abs(n) >= 1e7 || Math.abs(n) < 1e-3)) return n.toExponential(2);
        return fmtNum(n, 3);
      };
      const statsTable = '<details class="feature-stats-details" open>' +
        '<summary>Tampilkan / sembunyikan tabel statistik</summary>' +
        '<div class="table-wrap scroll"><table class="data feature-stats-table"><thead><tr>' +
          '<th>Fitur</th><th class="num">Valid n</th><th class="num">Missing</th>' +
          '<th class="num">Mean</th><th class="num">Median</th><th class="num">SD</th><th class="num">Min</th><th class="num">Max</th>' +
        '</tr></thead><tbody>' +
        stats.map(item => '<tr>' +
          '<td>' + esc(humanFeatureName(item.feature)) + '<small class="mono feature-raw-name">' + esc(item.feature) + '</small></td>' +
          '<td class="num">' + fmtNum(item.count,0) + '</td>' +
          '<td class="num">' + fmtNum(item.missing,0) + '</td>' +
          '<td class="num">' + statValue(item.mean) + '</td>' +
          '<td class="num">' + statValue(item.median) + '</td>' +
          '<td class="num">' + statValue(item.std) + '</td>' +
          '<td class="num">' + statValue(item.min) + '</td>' +
          '<td class="num">' + statValue(item.max) + '</td>' +
        '</tr>').join('') +
        '</tbody></table></div>' +
        '<div class="dataset-stat-foot">Statistik dihitung dari nilai non-missing pada snapshot TOI yang telah dibersihkan dan diberi fitur turunan. Satuan mengikuti definisi setiap kolom katalog atau besaran turunan.</div>' +
      '</details>';
      descriptiveEl.innerHTML = statsTable;
    }
  }
}

/* ---------- Numeric model metrics with visual score bars ---------- */
function renderMetrics(m){
  const el = document.getElementById('metrics-grid');
  if(!el) return;
  const rows = [
    ['Akurasi', 'accuracy', false, 'Persentase prediksi out-of-fold yang sesuai dengan label katalog.'],
    ['Akurasi seimbang', 'balanced_accuracy', false, 'Rata-rata ketepatan model pada kelompok planet dan bukan planet.'],
    ['Presisi', 'precision', false, 'Dari objek yang diprediksi planet-like, proporsi yang benar-benar berlabel planet.'],
    ['Recall', 'recall', false, 'Dari semua contoh planet pada fold validasi, bagian yang berhasil dikenali model.'],
    ['Skor F1 makro', 'macro_f1', false, 'Keseimbangan presisi dan recall pada kedua kelas.'],
    ['ROC AUC', 'roc_auc', false, 'Kemampuan memisahkan kedua kelas berdasarkan skor model.'],
    ['Average precision', 'average_precision', false, 'Kualitas urutan skor untuk menemukan contoh planet.'],
    ['Skor Brier', 'brier_score', true, 'Selisih kuadrat antara skor kelas dan label; makin dekat ke nol makin baik.']
  ];

  const cells = rows.map(([label, key, lowerBetter, desc]) => {
    const v = pick(m, key, key === 'macro_f1' ? 'f1' : (key === 'brier_score' ? 'brier' : key));
    let display = '—';
    let width = 0;
    if(v !== undefined && v !== null && v !== '' && isFinite(Number(v))){
      const n = Number(v);
      const ratio = Math.max(0, Math.min(1, n <= 1.0001 ? n : n / 100));
      display = lowerBetter ? fmtNum(n, 4) : fmtPct(ratio, 1);
      width = (lowerBetter ? 1 - ratio : ratio) * 100;
    }
    return '<div class="metric-cell">' +
             '<div class="metric-cell-top"><span class="metric-label">' + esc(label) + '</span></div>' +
             '<span class="metric-value">' + esc(display) + '</span>' +
             '<div class="metric-scale ' + (lowerBetter ? 'lower-better' : '') + '"><i style="width:' + width.toFixed(1) + '%"></i></div>' +
             '<span class="metric-desc">' + esc(desc) + (lowerBetter ? ' Skala batang dibalik agar batang yang lebih penuh menandakan skor yang lebih baik.' : '') + '</span>' +
           '</div>';
  }).join('');

  el.innerHTML = '<div class="metric-grid metric-grid-visual">' + cells + '</div>';
}

/* ---------- Readable Tabel perbandingan hasil prediksi with Color Highlight & Plain Labels ---------- */
function renderConfusion(cm){
  const el = document.getElementById('confusion-table');
  if(!el) return;
  if(!cm){
    el.innerHTML = '<div class="empty">Data ini belum tersedia. Perbarui data dan siapkan model terlebih dahulu.</div>';
    return;
  }
  let tn = 0, fp = 0, fn = 0, tp = 0;
  if(Array.isArray(cm) && Array.isArray(cm[0])){
    tn = cm[0][0] ?? 0; fp = cm[0][1] ?? 0;
    fn = cm[1]?.[0] ?? 0; tp = cm[1]?.[1] ?? 0;
  } else {
    tn = pick(cm,'tn','true_negative','true_negatives') ?? 0;
    fp = pick(cm,'fp','false_positive','false_positives') ?? 0;
    fn = pick(cm,'fn','false_negative','false_negatives') ?? 0;
    tp = pick(cm,'tp','true_positive','true_positives') ?? 0;
  }
  const total = tn + fp + fn + tp;
  const correct = tn + tp;
  const accNote = total > 0 ? fmtPct(correct / total, 1) : '—';

  el.innerHTML =
    '<div class="confusion"><table>' +
      '<thead><tr>' +
        '<th>Label katalog pada fold validasi ↓ / Hasil model →</th>' +
        '<th>Model memilih: contoh bukan planet</th>' +
        '<th>Model memilih: contoh planet</th>' +
      '</tr></thead>' +
      '<tbody>' +
        '<tr>' +
          '<th>Label data: contoh bukan planet</th>' +
          '<td class="cm-good">' + fmtNum(tn,0) + '<span class="cm-sub">✓ Sesuai dengan label data</span></td>' +
          '<td class="cm-warn">' + fmtNum(fp,0) + '<span class="cm-sub">✕ Diprediksi mirip planet, tetapi labelnya bukan planet</span></td>' +
        '</tr>' +
        '<tr>' +
          '<th>Label data: contoh planet</th>' +
          '<td class="cm-warn">' + fmtNum(fn,0) + '<span class="cm-sub">✕ Label planet pada fold validasi tidak dikenali model</span></td>' +
          '<td class="cm-good">' + fmtNum(tp,0) + '<span class="cm-sub">✓ Sesuai dengan label data</span></td>' +
        '</tr>' +
      '</tbody>' +
    '</table></div>' +
    '<div class="small muted" style="margin-top:8px;">Ringkasnya: dari <b>' + fmtNum(total,0) + '</b> prediksi out-of-fold, model menghasilkan prediksi yang sesuai dengan label data sebanyak <b>' + fmtNum(correct,0) + '</b> objek (<b>' + accNote + '</b>).</div>';
}

// Nama fitur untuk tampilan. Kunci tetap memakai nama kolom asli model.
const FEATURE_NAMES_ID = Object.freeze({
  pl_orbper: 'Periode orbit',
  pl_trandurh: 'Durasi transit',
  pl_trandep: 'Kedalaman transit',
  pl_rade: 'Jari-jari planet',
  pl_insol: 'Energi bintang yang diterima planet',
  pl_eqt: 'Suhu kesetimbangan planet',
  st_tmag: 'Kecerlangan bintang (TESS)',
  st_dist: 'Jarak bintang',
  st_teff: 'Suhu efektif bintang',
  st_logg: 'Gravitasi permukaan bintang',
  st_rad: 'Jari-jari bintang',
  duration_fraction: 'Perbandingan durasi transit dengan periode orbit',
  radius_ratio_catalog: 'Perbandingan jari-jari planet dan bintang',
  expected_transit_depth_ppm: 'Perkiraan kedalaman transit',
  relative_depth_discrepancy: 'Selisih relatif kedalaman transit'
});

function humanFeatureName(key){
  if(!key) return '—';
  const raw = String(key);
  if(raw.startsWith('missingindicator_')){
    const base = raw.slice('missingindicator_'.length);
    return 'Indikator kosong · ' + (FEATURE_NAMES_ID[base] || base);
  }
  return FEATURE_NAMES_ID[raw] || raw;
}

function renderImportances(list){
  const el = document.getElementById('importance-list');
  if(!el) return;
  let items = [];
  if(Array.isArray(list)){
    items = list.map(it => {
      if(Array.isArray(it)) return {name: it[0], value: Number(it[1])};
      return {
        name: pick(it,'name','feature','label'),
        value: Number(pick(it,'importance','value','weight','score'))
      };
    });
  } else if(list && typeof list === 'object'){
    items = Object.entries(list).map(([name, value]) => ({name, value: Number(value)}));
  }
  items = items.filter(it => it.name && isFinite(it.value))
               .sort((a,b) => b.value - a.value)
               .slice(0, 8);
  if(!items.length){
    el.innerHTML = '<div class="empty">Data belum tersedia.</div>';
    return;
  }
  const max = Math.max(...items.map(i => i.value), 0.0001);
  el.innerHTML = items.map(it => {
    const pct = Math.max(0, Math.min(100, (it.value / max) * 100));
    const displayName = humanFeatureName(it.name);
    return '<div class="bar-row">' +
      '<div class="bar-label" title="' + esc(displayName + ' (' + it.name + ')') + '">' + esc(displayName) + '</div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
      '<div class="bar-val">' + fmtPct(it.value, 1) + '</div>' +
    '</div>';
  }).join('');
}

/* ---------- Clustering ---------- */


/* ---------- Readable Clustering Panel ---------- */
function renderClustering(c){
  const el = document.getElementById('clustering-panel');
  if(!el) return;
  if(!c){
    el.innerHTML = '<div class="empty">Data ini belum tersedia. Perbarui data dan siapkan model terlebih dahulu.</div>';
    return;
  }

  const sil = pick(c,'silhouette','silhouette_score');
  const ari = pick(c,'ari','adjusted_rand_score');
  const nmi = pick(c,'nmi','normalized_mutual_info');
  const samples = pick(c,'n_sampled','n_samples','samples','count');
  const clusters = Array.isArray(c) ? c : (pick(c,'clusters','groups','summary') || []);
  const populations = pick(c,'cluster_population') || {};
  const compositions = pick(c,'cluster_compositions') || {};

  const kvs = [
    sil !== undefined && sil !== null ? ['Skor Silhouette <span class="kv-note">Menggambarkan seberapa rapat anggota kelompok dan seberapa jauh kelompok dari kelompok lain (-1 sampai +1)</span>', fmtNum(sil, 3)] : null,
    ari !== undefined && ari !== null ? ['Indeks Rand (ARI) <span class="kv-note">Membandingkan hasil kelompok dengan label yang tercatat di katalog</span>', fmtNum(ari, 3)] : null,
    nmi !== undefined && nmi !== null ? ['NMI <span class="kv-note">Mengukur keselarasan kelompok data dengan label katalog (0 sampai 1)</span>', fmtNum(nmi, 3)] : null,
    samples !== undefined && samples !== null ? ['Jumlah objek dalam pengelompokan', fmtNum(samples, 0) + ' objek'] : null
  ].filter(Boolean);

  let html = '';
  if(kvs.length){
    html += '<div class="panel" style="margin-bottom:12px;">' +
      kvs.map(([k, v]) => '<div class="kv"><span>' + k + '</span><span>' + esc(v) + '</span></div>').join('') +
    '</div>';
  }
  if(populations && Object.keys(populations).length){
    const maxPopulation = Math.max(...Object.values(populations).map(Number), 1);
    html += '<div class="panel" style="margin-bottom:12px;"><div class="section-eyebrow" style="margin-bottom:8px;">Distribusi anggota klaster</div><div class="dist-list">' +
      Object.entries(populations).map(([clusterId, count], index) => {
        const comp = compositions[clusterId] || {};
        const planetCount = Number(comp.CP || 0) + Number(comp.KP || 0);
        const fpCount = Number(comp.FP || 0) + Number(comp.FA || 0);
        return '<div><div class="dist-row"><span class="dist-label">Klaster #' + esc(clusterId) + '</span><div class="dist-track"><i class="dist-fill ' + (index ? 'alt' : '') + '" style="width:' + (Number(count)/maxPopulation*100).toFixed(1) + '%"></i></div><span class="dist-value">' + fmtNum(count,0) + '</span></div><div class="small muted" style="margin:3px 0 8px 0;">Planet-like: ' + fmtNum(planetCount,0) + ' · False-positive-like: ' + fmtNum(fpCount,0) + '</div></div>';
      }).join('') + '</div></div>';
  }
  if(Array.isArray(clusters) && clusters.length){
    html += '<div class="table-wrap scroll"><table class="data">' +
      '<thead><tr>' +
        '<th>Kelompok</th>' +
        '<th class="num">Jumlah Objek</th>' +
        '<th class="num">Proporsi berlabel planet</th>' +
        '<th class="num">Median Ukuran</th>' +
      '</tr></thead><tbody>' +
      clusters.map((g, i) => {
        const id = pick(g,'cluster_id','cluster','id','name') ?? (i + 1);
        const count = pick(g,'size','count','n_samples','n');
        const rate = pick(g,'planet_fraction','planet_rate','positive_rate');
        const rad = pick(g,'median_pl_rade','median_radius','pl_rade');
        return '<tr>' +
          '<td><b>Klaster #' + esc(id) + '</b></td>' +
          '<td class="num">' + (count !== undefined ? fmtNum(count, 0) : '—') + '</td>' +
          '<td class="num">' + (rate !== undefined ? fmtPct(rate, 1) : '—') + '</td>' +
          '<td class="num">' + (rad !== undefined ? fmtNum(rad, 2) + ' R⊕' : '—') + '</td>' +
        '</tr>';
      }).join('') +
    '</tbody></table></div>';
  }
  el.innerHTML = html || '<div class="empty">Data belum tersedia.</div>';
}

/* ---------- Readable Classification Report with Plain-Language Verdict ---------- */
let lastReportData = null;
let lastReportPlanet = null;
function renderReport(data){
  const panel = document.getElementById('result-panel');
  const placeholder = document.getElementById('result-placeholder');
  if(!panel) return;
  if(placeholder) placeholder.classList.add('hidden');

  const r = data.report || data;
  const obj = r.object || r;
  const model = r.model || r;
  const probs = model.probability_estimates || r.probabilities || r;
  const votes = model.tree_votes || r.votes || r;
  const phys = r.physics || r.physics_check || r;
  const cl = r.hierarchical_analysis || r.clustering || {};
  const similar = r.similar_archived_objects || r.similar_objects || r.neighbors || [];
  const prep = r.preprocessing || {};
  const inputs = r.input_measurements || {};

  const name = pick(obj,'identifier','object_id','name','tic_id') || 'Kandidat tanpa nama';
  const tic = pick(obj,'tic_id','tic');
  const ts = pick(obj,'analysis_timestamp','timestamp','analyzed_at');

  const pred = pick(model,'prediction','label','classification');
  const pPlanet = Number(pick(probs,'planet_like','planet','probability_planet') ?? 0);
  const pFP = Number(pick(probs,'false_positive_like','false_positive','probability_fp') ?? (1 - pPlanet));
  const conf = pick(model,'confidence','confidence_score') ?? Math.max(pPlanet, pFP);
  const thresh = pick(model,'confidence_threshold','threshold');
  const nTrees = pick(votes,'total_trees','n_trees') ?? 400;
  const vPlanet = pick(votes,'planet_like_trees','planet_votes','planet_trees');
  const vFP = pick(votes,'false_positive_trees','fp_votes','false_positive_like_trees');
  const reviewReasonsRaw = pick(model,'review_reasons','warnings') || [];
  const reviewReasons = Array.isArray(reviewReasonsRaw) ? reviewReasonsRaw.slice() : [];
  const reviewReason = pick(model,'review_reason');
  if(reviewReason){
    const reasonText = String(reviewReason);
    if(reasonText.includes('Tree-vote fraction')){
      reviewReasons.push('Hasil pemungutan suara pohon keputusan berbeda cukup jauh dari skor gabungan model. Karena keduanya belum sejalan, hasil ini perlu ditinjau.');
    } else if(reasonText.includes('Neither class probability')){
      reviewReasons.push('Skor untuk kelompok planet maupun bukan planet belum mencapai batas minimum yang kamu pilih.');
    } else {
      reviewReasons.push(reasonText);
    }
  }

  const reportId = pick(r,'report_id','id') || pick(data,'report_id');
  const previousRenderedReportId = WORKFLOW_STATE.currentReportId;
  if(previousRenderedReportId && reportId && String(previousRenderedReportId) !== String(reportId)){
    studioPlanetState = null;
    if(studioEngine) studioEngine.clearPlanet();
    if(modalEngine) modalEngine.clearPlanet();
    closePlanetCloseupModal();
  }
  const inputValue = key => {
    const entry = inputs && inputs[key];
    if(entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'value')) return entry.value;
    return entry;
  };
  const rawMeasurements = {};
  Object.keys(inputs || {}).forEach(key => { rawMeasurements[key] = inputValue(key); });
  const effectiveMeasurements = {...rawMeasurements};
  const imputedValues = prep.imputed_values || {};
  ['pl_orbper','pl_trandurh','pl_trandep','pl_rade','pl_insol','pl_eqt','st_tmag','st_dist','st_teff','st_logg','st_rad'].forEach(key => {
    const current = effectiveMeasurements[key];
    if((current === null || current === undefined || current === '') && imputedValues[key] !== undefined && imputedValues[key] !== null){
      effectiveMeasurements[key] = Number(imputedValues[key]);
    }
  });
  const reportPlanetObj = {
    name: name,
    object_id: name,
    identifier: name,
    tic_id: tic || '',
    report_id: reportId || '',
    prediction: pred || '',
    probability_planet: pPlanet,
    _isAnalyzedRecord: true,
    ...effectiveMeasurements
  };
  lastReportData = r;
  lastReportPlanet = reportPlanetObj;
  WORKFLOW_STATE.currentReportId = validReportId(String(reportId || '')) ? String(reportId) : null;
  const reportModelSignature = String(pick(model,'version','model_version') || '');
  const reportMatchesCurrentModel = !WORKFLOW_STATE.dataSignature || !reportModelSignature || reportModelSignature === WORKFLOW_STATE.dataSignature;
  WORKFLOW_STATE.analysisComplete = Boolean(
    WORKFLOW_STATE.currentReportId && WORKFLOW_STATE.dataReady &&
    WORKFLOW_STATE.dataReviewed && reportMatchesCurrentModel
  );
  let reviewedStored = false;
  try{ reviewedStored = localStorage.getItem(WORKFLOW_REVIEW_KEY) === WORKFLOW_STATE.currentReportId; }catch(_){}
  WORKFLOW_STATE.resultsReviewed = Boolean(reviewedStored && WORKFLOW_STATE.analysisComplete);
  if(!reportMatchesCurrentModel){
    WORKFLOW_STATE.resultsReviewed = false;
  }
  _lastReportSharePayload = {
    ...reportPlanetObj,
    identifier: name,
    confidence: conf,
    probability_fp: pFP
  };
  currentCloseupPlanet = reportPlanetObj;

  const physClass = classifyExoplanetPhysics(reportPlanetObj);
  const predLower = String(pred || '').toLowerCase();
  const predIsNotPlanet = predLower.includes('false') || predLower.includes('palsu') || predLower.includes('bukan planet') || predLower.includes('sinyal bukan planet');
  let verdictCls = 'review';
  let verdictSentence = '';
  if(predLower.includes('planet') && !predIsNotPlanet && !predLower.includes('review') && !predLower.includes('tinjau')){
    verdictCls = 'planet';
    verdictSentence = 'Dari angka yang kamu masukkan, data <b>' + esc(name) + '</b> lebih didukung oleh kelompok contoh planet yang dipelajari model. Skor dukungannya <b>' + fmtPct(pPlanet, 1) + '</b>' +
      (vPlanet !== undefined ? ' — <b>' + fmtNum(vPlanet,0) + ' dari ' + fmtNum(nTrees,0) + '</b> pohon keputusan juga memilih kelompok ini.' : '.') +
      ' Dari parameter yang tersedia, ukuran objek ini diperkirakan masuk kelompok <b>' + esc(physClass.planetType) + '</b> dan kondisi suhunya digambarkan sebagai <b>' + esc(physClass.thermalZone) + '</b>. Keduanya hanya perkiraan sederhana. Hasil model ini adalah penyaringan awal, bukan konfirmasi bahwa objek tersebut benar-benar planet.';
  } else if(predIsNotPlanet){
    verdictCls = 'fp';
    verdictSentence = 'Dari angka yang kamu masukkan, data <b>' + esc(name) + '</b> lebih didukung oleh kelompok contoh sinyal bukan planet dalam data pelatihan. Skor dukungannya <b>' + fmtPct(pFP, 1) + '</b>' +
      (vFP !== undefined ? ' — <b>' + fmtNum(vFP,0) + ' dari ' + fmtNum(nTrees,0) + '</b> pohon keputusan juga memilih kelompok ini.' : '.') +
      ' Hasil ini belum menjelaskan apa penyebab sinyal tersebut. Gerhana pada sistem bintang ganda atau gangguan pengamatan, misalnya, dapat menghasilkan pola serupa. Data dan pengamatan lanjutan tetap diperlukan untuk memeriksanya.';
  } else {
    verdictCls = 'review';
    verdictSentence = 'Untuk <b>' + esc(name) + '</b>, model belum cukup yakin untuk memilih kelompok planet atau bukan planet. Skor dukungan untuk kelompok planet adalah <b>' + fmtPct(pPlanet, 1) + '</b>. ' +
      'Status ini muncul jika kedua skor belum mencapai batas yang kamu pilih, atau jika skor gabungan model berbeda cukup jauh dari hasil suara pohon-pohon keputusan. Coba periksa kembali angka yang dimasukkan. Jika ada, bandingkan juga dengan data pengamatan lain.';
  }

  const obsDepth = pick(phys,'observed_depth_ppm','observed_depth') ?? inputValue('pl_trandep');
  const expDepth = pick(phys,'expected_depth_ppm','expected_depth');
  const relDiff = pick(phys,'relative_depth_discrepancy','relative_difference','depth_rel_diff');
  const radiusRatio = pick(phys,'radius_ratio_from_catalog','radius_ratio','rp_rs');
  const radiusRatioFromDepth = pick(phys,'radius_ratio_from_depth');
  const durationFraction = pick(phys,'duration_fraction');
  const physNote = pick(phys,'interpretation','note','summary','explanation');
  const hasObservedDepth = obsDepth !== undefined && obsDepth !== null && isFinite(Number(obsDepth));
  const hasExpectedDepth = expDepth !== undefined && expDepth !== null && isFinite(Number(expDepth));
  const physStatusId = (hasObservedDepth && hasExpectedDepth)
    ? 'Pengukuran dan estimasi geometri tersedia'
    : (hasExpectedDepth ? 'Estimasi geometri tersedia; kedalaman terukur tidak tersedia'
      : (hasObservedDepth ? 'Kedalaman terukur tersedia; radius planet/bintang belum lengkap'
        : 'Data belum cukup untuk menghitung kedalaman transit'));

  const missingCols = pick(prep,'missing_features','imputed_features') || [];
  const missingFrac = pick(prep,'missing_fraction');
  const ood = pick(prep,'out_of_distribution','is_ood');
  const trainingEvaluation = r.training_evaluation || {};
  const evaluationMetrics = trainingEvaluation.metrics || {};
  const cvMetricKeys = [
    ['Accuracy', 'accuracy'],
    ['Balanced accuracy', 'balanced_accuracy'],
    ['Macro F1', 'macro_f1'],
    ['ROC AUC', 'roc_auc']
  ];
  const cvMetricsHtml = cvMetricKeys.map(([label, key]) => {
    const value = evaluationMetrics[key];
    return '<div class="report-metric-chip"><span>' + label + '</span><b>' + (value !== undefined && value !== null ? fmtPct(value, 1) : '—') + '</b></div>';
  }).join('');
  const missingNames = Array.isArray(missingCols) ? missingCols.map(humanFeatureName) : [];
  const missingSummary = missingNames.length
    ? missingNames.slice(0, 5).join(', ') + (missingNames.length > 5 ? ' +' + (missingNames.length - 5) + ' lainnya' : '')
    : 'Tidak ada fitur yang perlu diimputasi.';

  const physicsBarMax = Math.max(
    hasObservedDepth ? Number(obsDepth) : 0,
    hasExpectedDepth ? Number(expDepth) : 0,
    1
  );
  const physicsComparisonHtml = (hasObservedDepth || hasExpectedDepth)
    ? '<div class="physics-comparison">' +
        '<div class="physics-bar-row"><span>Kedalaman terukur</span><div class="physics-bar-track"><i style="width:' + (hasObservedDepth ? Math.max(0, Math.min(100, Number(obsDepth) / physicsBarMax * 100)) : 0).toFixed(1) + '%"></i></div><b>' + (hasObservedDepth ? fmtNum(obsDepth, 1) + ' ppm' : '—') + '</b></div>' +
        '<div class="physics-bar-row"><span>Estimasi geometri</span><div class="physics-bar-track estimated"><i style="width:' + (hasExpectedDepth ? Math.max(0, Math.min(100, Number(expDepth) / physicsBarMax * 100)) : 0).toFixed(1) + '%"></i></div><b>' + (hasExpectedDepth ? fmtNum(expDepth, 1) + ' ppm' : '—') + '</b></div>' +
      '</div>'
    : '<div class="empty">Perbandingan kedalaman belum dapat dihitung dari parameter yang tersedia.</div>';

  const processFlowHtml = '<section class="analysis-flow-card">' +
    '<div class="analysis-flow-heading"><div><span class="workflow-kicker">JEJAK PEMROSESAN KANDIDAT</span><h3>Bagaimana hasil ini dihasilkan?</h3></div><span class="analysis-model-version">' + esc(model.version || 'Random Forest') + '</span></div>' +
    '<div class="analysis-flow-grid">' +
      '<div><span>01 · INPUT</span><b>11 parameter dasar</b><small>' + Object.values(rawMeasurements).filter(v => v !== null && v !== undefined && v !== '').length + ' parameter terisi dari katalog/form.</small></div>' +
      '<div><span>02 · FEATURE ENGINEERING</span><b>15 fitur model</b><small>11 parameter dasar dan 4 fitur turunan berbasis transit.</small></div>' +
      '<div><span>03 · IMPUTATION</span><b>Median training set</b><small>' + esc(String(missingCols.length || 0)) + ' fitur terindikasi kosong: ' + esc(missingSummary) + '</small></div>' +
      '<div><span>04 · CLASSIFIER</span><b>' + fmtNum(nTrees, 0) + ' decision trees</b><small>Skor ensemble dan suara pohon diperiksa bersama ambang ' + (thresh !== undefined ? fmtPct(thresh, 0) : 'default') + '.</small></div>' +
      '<div><span>05 · PHYSICS CHECK</span><b>Transit geometry</b><small>Bandingkan kedalaman terukur dengan (R<sub>p</sub>/R<sub>★</sub>)².</small></div>' +
      '<div><span>06 · UNSUPERVISED CHECK</span><b>' + (pick(cl,'nearest_cluster') !== undefined && pick(cl,'nearest_cluster') !== null ? 'Cluster #' + esc(pick(cl,'nearest_cluster')) : 'Tidak tersedia') + '</b><small>Pengelompokan membantu membandingkan kemiripan; bukan konfirmasi independen.</small></div>' +
    '</div>' +
    '<div class="report-cv-strip"><div class="report-cv-title">Evaluasi model pada data latih · out-of-fold cross-validation</div><div class="report-cv-metrics">' + cvMetricsHtml + '</div><div class="small muted">' + esc(trainingEvaluation.cv_strategy || 'Strategi validasi tidak dicantumkan pada laporan.') + '</div></div>' +
  '</section>';

  const similarHtml = (Array.isArray(similar) && similar.length)
    ? '<div class="table-wrap scroll"><table class="data">' +
        '<thead><tr>' +
          '<th>Objek pembanding di katalog NASA</th>' +
          '<th>Label di katalog NASA</th>' +
          '<th class="num">Jarak antarparameter (makin kecil, makin dekat)</th>' +
          '<th class="num">Orbit (hari)</th>' +
          '<th class="num">Ukuran (R⊕)</th>' +
        '</tr></thead><tbody>' +
        similar.slice(0, 5).map(s => {
          const sid = pick(s,'toi','identifier','object_id','tic_id','name') || '—';
          const disp = pick(s,'tfopwg_disp','disposition','label') || '—';
          const dist = pick(s,'standardized_distance','distance','euclidean_distance');
          const per = pick(s,'pl_orbper','period');
          const rad = pick(s,'pl_rade','radius');
          return '<tr>' +
            '<td><b>' + esc(sid) + '</b></td>' +
            '<td><span class="badge badge-neutral">' + esc(disp) + '</span></td>' +
            '<td class="num">' + (dist !== undefined ? fmtNum(dist, 2) : '—') + '</td>' +
            '<td class="num">' + (per !== undefined ? fmtNum(per, 2) : '—') + '</td>' +
            '<td class="num">' + (rad !== undefined ? fmtNum(rad, 2) : '—') + '</td>' +
          '</tr>';
        }).join('') +
      '</tbody></table></div>'
    : '<div class="empty">Belum ada objek pembanding untuk ditampilkan.</div>';

  const detailedMetricRows = [
    ['Accuracy', 'accuracy', false],
    ['Balanced accuracy', 'balanced_accuracy', false],
    ['Precision', 'precision', false],
    ['Recall', 'recall', false],
    ['Macro F1', 'macro_f1', false],
    ['F1 planet-like', 'f1_planet_like', false],
    ['F1 false-positive-like', 'f1_false_positive_like', false],
    ['ROC AUC', 'roc_auc', false],
    ['Average precision', 'average_precision', false],
    ['Brier score', 'brier_score', true]
  ];
  const detailedMetricsHtml = detailedMetricRows.map(([label,key,lowerBetter]) => {
    const value = evaluationMetrics[key];
    const formatted = value === undefined || value === null
      ? '—'
      : (lowerBetter ? fmtNum(value,4) : fmtPct(value,1));
    return '<div class="result-metric"><span>' + esc(label) + '</span><b>' + formatted + '</b></div>';
  }).join('');

  const cmRaw = trainingEvaluation.confusion_matrix || null;
  let cmTN = 0, cmFP = 0, cmFN = 0, cmTP = 0;
  if(Array.isArray(cmRaw) && Array.isArray(cmRaw[0])){
    cmTN = Number(cmRaw[0][0] || 0); cmFP = Number(cmRaw[0][1] || 0);
    cmFN = Number(cmRaw[1]?.[0] || 0); cmTP = Number(cmRaw[1]?.[1] || 0);
  }
  const cmTotal = cmTN + cmFP + cmFN + cmTP;
  const candidateConfusionHtml = cmRaw
    ? '<div class="result-confusion-grid">' +
        '<div class="result-cm-cell"><span>True negative · bukan planet dikenali benar</span><b>' + fmtNum(cmTN,0) + '</b><small>Label FP/FA → prediksi 0</small></div>' +
        '<div class="result-cm-cell warn"><span>False positive · bukan planet salah diprediksi</span><b>' + fmtNum(cmFP,0) + '</b><small>Label FP/FA → prediksi 1</small></div>' +
        '<div class="result-cm-cell warn"><span>False negative · planet terlewat</span><b>' + fmtNum(cmFN,0) + '</b><small>Label CP/KP → prediksi 0</small></div>' +
        '<div class="result-cm-cell"><span>True positive · planet dikenali benar</span><b>' + fmtNum(cmTP,0) + '</b><small>Label CP/KP → prediksi 1</small></div>' +
      '</div><div class="dataset-stat-foot">Total prediksi out-of-fold: ' + fmtNum(cmTotal,0) + '. Nilai berasal dari validasi silang pada data pelatihan, bukan test set eksternal independen.</div>'
    : '<div class="empty">Confusion matrix belum tersedia pada metadata model.</div>';

  const importanceInput = pick(model,'global_feature_importance') || trainingEvaluation.feature_importances || [];
  const importanceRows = Array.isArray(importanceInput) ? importanceInput.map(item => ({
    name: Array.isArray(item) ? item[0] : pick(item,'feature','name'),
    value: Number(Array.isArray(item) ? item[1] : pick(item,'importance','value'))
  })).filter(item => item.name && isFinite(item.value)).sort((a,b) => b.value-a.value).slice(0,10) : [];
  const maxImportance = Math.max(...importanceRows.map(item => item.value), 0.000001);
  const candidateImportanceHtml = importanceRows.length
    ? '<div class="result-feature-bars">' + importanceRows.map(item =>
        '<div class="result-feature-row"><span class="result-feature-name" title="' + esc(item.name) + '">' + esc(humanFeatureName(item.name)) + '</span><div class="result-feature-track"><i style="width:' + (item.value/maxImportance*100).toFixed(1) + '%"></i></div><span class="result-feature-value">' + fmtPct(item.value,1) + '</span></div>'
      ).join('') + '</div>'
    : '<div class="empty">Feature importance belum tersedia pada laporan kandidat.</div>';

  const clusterEvaluation = trainingEvaluation.clustering || {};
  const clusterMetricRows = [
    ['Silhouette', pick(clusterEvaluation,'silhouette')],
    ['ARI', pick(clusterEvaluation,'ari')],
    ['NMI', pick(clusterEvaluation,'nmi')]
  ];
  const clusterEvaluationHtml = '<div class="result-cluster-stats">' + clusterMetricRows.map(([label,value]) =>
    '<div class="result-cluster-stat"><span>' + label + '</span><b>' + (value === undefined || value === null ? '—' : fmtNum(value,3)) + '</b></div>'
  ).join('') + '</div>';

  const candidateAlgorithmHtml = '<div class="result-block">' +
    '<div class="result-block-head"><div><h3>Jejak algoritma pada kandidat ini</h3><p>Setiap tahap di bawah mengikuti urutan fungsi yang dijalankan backend saat laporan ini dibentuk.</p></div></div>' +
    '<div class="result-step-list">' +
      '<div class="result-step"><b>Input dan validasi skema</b><span>' + fmtNum(Object.values(rawMeasurements).filter(v => v !== null && v !== undefined && v !== '').length,0) + ' dari 11 parameter dasar tersedia. TIC, manual, dan CSV masuk ke skema fitur yang sama.</span></div>' +
      '<div class="result-step"><b>Feature engineering</b><span>Fungsi build_features membentuk 4 fitur tambahan: fraksi durasi, radius ratio katalog, expected depth, dan relative depth discrepancy.</span></div>' +
      '<div class="result-step"><b>Median imputation</b><span>' + fmtNum(missingCols.length,0) + ' fitur pada skema model kosong. Nilainya diisi oleh median training pipeline; indikator missingness ikut masuk ke model.</span></div>' +
      '<div class="result-step"><b>Random Forest inference</b><span>' + fmtNum(nTrees,0) + ' pohon menghasilkan voting. Skor kelas planet ' + fmtPct(pPlanet,1) + ' dan bukan planet ' + fmtPct(pFP,1) + ', lalu dibandingkan dengan threshold.</span></div>' +
      '<div class="result-step"><b>Physics diagnostic terpisah</b><span>Hitung rasio radius dan kedalaman transit ekspektasi dari parameter fisik. Hasil ini tidak mengubah label model secara otomatis.</span></div>' +
      '<div class="result-step"><b>Analisis klaster</b><span>' + (pick(cl,'nearest_cluster') !== undefined && pick(cl,'nearest_cluster') !== null ? 'Kandidat paling dekat dengan klaster #' + esc(pick(cl,'nearest_cluster')) + '.' : 'Klaster kandidat tidak tersedia.') + ' Tetangga terdekat digunakan untuk konteks kemiripan.</span></div>' +
    '</div>' +
    '<div class="result-algorithm-note"><b>Aturan keputusan:</b> hasil planet-like atau false-positive-like diberikan bila skor kelas mencapai ambang yang dipilih dan perbedaan antara proporsi voting pohon dengan skor ensemble tidak melebihi 0,20. Jika tidak, status menjadi <b>Perlu Ditinjau</b>.</div>' +
  '</div>';

  const reviewHtml = (Array.isArray(reviewReasons) && reviewReasons.length)
    ? '<div class="alert alert-warn" style="margin-top:14px;"><div><b>Kenapa hasil ini perlu ditinjau?</b><ul style="margin:6px 0 0 18px;">' +
        reviewReasons.map(rs => '<li>' + esc(rs) + '</li>').join('') +
      '</ul></div></div>'
    : '';

  const reportDownloadBtn = reportId
    ? '<a class="btn btn-secondary btn-sm" href="' + API.downloadReport + '?report_id=' + encodeURIComponent(reportId) + '" download>Unduh JSON</a>'
    : '';

  panel.innerHTML =
    '<div class="report-head">' +
      '<div>' +
        '<div class="report-eyebrow">Ringkasan pemeriksaan model dan parameter fisika' + (tic ? ' · TIC ' + esc(tic) : '') + '</div>' +
        '<div class="report-title">' + esc(name) + ' ' + renderPredBadge(pred) + '</div>' +
        '<div class="report-sub">' + (ts ? 'Waktu pemeriksaan: ' + esc(fmtDateTime(ts)) : 'Hasil terbaru') +
        (thresh !== undefined ? ' · Batas skor: ' + fmtPct(thresh, 0) : '') + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">' +
        '<button type="button" class="btn btn-accent-3d btn-sm" onclick="openReportPlanetStudio()">Tahap 4 · Visualisasi 3D →</button>' +
        '<button type="button" class="btn btn-secondary btn-sm" onclick="openShareFromReport()">Bagikan hasil</button>' +
        reportDownloadBtn +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="toggleJSON()">Lihat data JSON</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" onclick="copyJSON()">Salin data JSON</button>' +
      '</div>' +
    '</div>' +

    processFlowHtml +

    '<div class="verdict-hero ' + verdictCls + '">' +
      '<div class="verdict-eyebrow">Bagaimana membaca hasilnya?</div>' +
      '<div class="verdict-text">' + verdictSentence + '</div>' +
    '</div>' +

    reviewHtml +

    '<div class="prob-grid">' +
      '<div class="prob-card prob-card-primary">' +
        '<div class="prob-head">' +
          '<span class="prob-label">Dukungan model untuk kelompok planet</span>' +
          '<span class="prob-value">' + fmtPct(pPlanet, 1) + '</span>' +
        '</div>' +
        '<div class="prob-bar"><div class="prob-bar-fill" style="width:' + Math.max(0, Math.min(100, pPlanet * 100)).toFixed(1) + '%"></div></div>' +
        '<div class="small muted" style="margin-top:8px;">' + (vPlanet !== undefined ? fmtNum(vPlanet,0) + ' dari ' + fmtNum(nTrees,0) + ' pohon keputusan memilih kelompok mirip planet' : 'Skor yang diberikan model Random Forest') + '</div>' +
      '</div>' +
      '<div class="prob-card">' +
        '<div class="prob-head">' +
          '<span class="prob-label">Dukungan model untuk kelompok bukan planet</span>' +
          '<span class="prob-value">' + fmtPct(pFP, 1) + '</span>' +
        '</div>' +
        '<div class="prob-bar"><div class="prob-bar-fill muted" style="width:' + Math.max(0, Math.min(100, pFP * 100)).toFixed(1) + '%"></div></div>' +
        '<div class="small muted" style="margin-top:8px;">' + (vFP !== undefined ? fmtNum(vFP,0) + ' dari ' + fmtNum(nTrees,0) + ' pohon keputusan memilih kelompok bukan planet' : 'Skor model untuk kelompok bukan planet') + '</div>' +
      '</div>' +
    '</div>' +
    '<div class="small muted" style="margin-top:8px;">Skor ini menunjukkan seberapa dekat data dengan pola yang dipelajari model. Skor bukan persentase kepastian dan tidak membuktikan bahwa objek ini planet atau bukan planet.</div>' +

    candidateAlgorithmHtml +

    '<div class="result-analytics">' +
      '<section class="result-block">' +
        '<div class="result-block-head"><div><h3>Evaluasi performa model</h3><p>Metrik berasal dari prediksi out-of-fold saat pelatihan model. ROC AUC dan average precision menilai pemisahan skor; Brier score makin baik bila mendekati nol.</p></div></div>' +
        '<div class="result-metric-grid">' + detailedMetricsHtml + '</div>' +
        '<div class="dataset-stat-foot">' + esc(trainingEvaluation.cv_strategy || 'Strategi validasi tidak tersedia pada laporan.') + '</div>' +
      '</section>' +
      '<div class="result-analytics-grid">' +
        '<section class="result-block"><div class="result-block-head"><div><h3>Confusion matrix out-of-fold</h3><p>Label katalog dibandingkan dengan prediksi model pada fold validasi.</p></div></div>' + candidateConfusionHtml + '</section>' +
        '<section class="result-block"><div class="result-block-head"><div><h3>Feature importance</h3><p>Kontribusi global relatif fitur dalam Random Forest; bukan pengaruh kausal dan bukan atribusi spesifik kandidat.</p></div></div>' + candidateImportanceHtml + '</section>' +
      '</div>' +
      '<section class="result-block"><div class="result-block-head"><div><h3>Diagnostik clustering</h3><p>Analisis tanpa label menggunakan Agglomerative Clustering; metrik berikut membandingkan struktur kelompok dengan label katalog.</p></div></div>' + clusterEvaluationHtml + '<div class="dataset-stat-foot">Klaster kandidat: ' + (pick(cl,'nearest_cluster') !== undefined && pick(cl,'nearest_cluster') !== null ? ' #' + esc(pick(cl,'nearest_cluster')) : ' belum tersedia') + ' · anggota klaster: ' + fmtNum(pick(cl,'cluster_population'),0) + ' · jumlah sampel training clustering: ' + fmtNum(pick(clusterEvaluation,'n_sampled'),0) + '.</div></section>' +
    '</div>' +

    '<div class="report-body">' +
      '<div class="two-col">' +
        '<div class="panel">' +
          '<div class="form-section-head" style="margin-bottom:10px;"><span class="form-section-head-title">Cek sederhana berdasarkan fisika</span></div>' +
          '<div class="kv"><span>Status perhitungan</span><span><b>' + esc(physStatusId) + '</b></span></div>' +
          '<div class="kv"><span>Kelompok ukuran visual (estimasi)</span><span>' + esc(physClass.planetType) + '</span></div>' +
          '<div class="kv"><span>Zona termal visual (estimasi)</span><span>' + esc(physClass.thermalZone) + '</span></div>' +
          '<div class="kv"><span>Radius ratio dari katalog (Rₚ/R★)</span><span>' + (radiusRatio !== undefined && radiusRatio !== null ? fmtNum(radiusRatio, 5) : '—') + '</span></div>' +
          '<div class="kv"><span>Radius ratio dari kedalaman terukur</span><span>' + (radiusRatioFromDepth !== undefined && radiusRatioFromDepth !== null ? fmtNum(radiusRatioFromDepth, 5) : '—') + '</span></div>' +
          '<div class="kv"><span>Fraksi durasi transit / periode</span><span>' + (durationFraction !== undefined && durationFraction !== null ? fmtPct(durationFraction, 3) : '—') + '</span></div>' +
          '<div class="kv"><span>Selisih relatif kedalaman (terukur vs estimasi)</span><span>' + (relDiff !== undefined && relDiff !== null ? fmtPct(relDiff, 1) : '—') + '</span></div>' +
          '<div class="physics-chart-title">Perbandingan kedalaman transit</div>' +
          physicsComparisonHtml +
          (physNote ? '<div class="help-note">' + esc(physNote) + '</div>' : '') +
          '<div class="help-note">Perhitungan menggunakan pendekatan geometri sederhana. Model visual planet dan zona termal bukan hasil pengukuran permukaan; selisih kedalaman bukan aturan tunggal untuk memastikan status kandidat.</div>' +
        '</div>' +

        '<div class="panel">' +
          '<div class="form-section-head" style="margin-bottom:10px;"><span class="form-section-head-title">Ringkasan hasil model dan data</span></div>' +
          '<div class="kv"><span>Skor dukungan tertinggi model</span><span>' + fmtPct(conf, 1) + '</span></div>' +
          '<div class="kv"><span>Versi model</span><span>' + esc(model.version || '—') + '</span></div>' +
          '<div class="kv"><span>Jumlah data pelatihan</span><span>' + fmtNum(trainingEvaluation.n_training_records, 0) + '</span></div>' +
          '<div class="kv"><span>Jumlah grup host/TIC</span><span>' + fmtNum(trainingEvaluation.n_groups, 0) + '</span></div>' +
          '<div class="kv"><span>Klaster parameter terdekat</span><span>' + (pick(cl,'nearest_cluster') !== undefined && pick(cl,'nearest_cluster') !== null ? 'Klaster #' + esc(pick(cl,'nearest_cluster')) : '—') + '</span></div>' +
          '<div class="kv"><span>Jumlah anggota klaster</span><span>' + fmtNum(pick(cl,'cluster_population'), 0) + '</span></div>' +
          '<div class="kv"><span>Jumlah fitur yang diimputasi</span><span>' + fmtNum(missingCols.length, 0) + '</span></div>' +
        '</div>' +
      '</div>' +

      '<div style="margin-top:20px;">' +
        '<div class="section-eyebrow" style="margin-bottom:8px;">Lima objek katalog NASA dengan parameter terdekat</div>' +
        similarHtml +
      '</div>' +

      '<pre id="json-panel" class="hidden" style="margin-top:16px;">' + esc(JSON.stringify(r, null, 2)) + '</pre>' +
    '</div>';

  panel.classList.remove('hidden');
  updateWorkflowLocks();
  if(!_restoringLatestReport) switchPage('results');
  setTimeout(() => {
    if(!_restoringLatestReport){
      const resultSection = document.getElementById('result-section');
      if(resultSection) resultSection.scrollIntoView({behavior:'smooth', block:'start'});
    }
  }, 120);
}

async function openReportPlanetStudio(){
  if(!WORKFLOW_STATE.resultsReviewed){
    showToast('Tinjau hasil analisis pada tahap 3 terlebih dahulu.');
    return false;
  }
  let loaded = false;
  if(lastReportPlanet && lastReportPlanet._isAnalyzedRecord && validReportId(String(lastReportPlanet.report_id || ''))){
    loaded = loadPlanetIntoStudio(lastReportPlanet);
  }
  if(!loaded){
    const rows = getAnalyzedPlanetRows();
    const idx = rows.findIndex(row => validReportId(String(row.report_id || '')));
    if(idx >= 0) loaded = await selectAnalyzedPlanet(idx, rows);
  }
  if(!loaded){
    showToast('Belum ada laporan analisis tersimpan yang dapat divisualisasikan. Jalankan analisis terlebih dahulu.');
    updateWorkflowLocks();
    return false;
  }
  renderStudioSpecimens();
  return switchPage('studio');
}

function renderReference(ref){
  const el = document.getElementById('reference-panel');
  if(!el) return;
  let rows = [];
  if(Array.isArray(ref)){
    rows = ref;
  } else if(ref && typeof ref === 'object'){
    const methods = pick(ref,'discovery_methods','methods','by_method');
    if(methods && typeof methods === 'object' && !Array.isArray(methods)){
      rows = Object.entries(methods).map(([method, count]) => ({method, count}));
    } else if(Array.isArray(ref.items)){
      rows = ref.items;
    }
  }
  if(!rows.length){
    el.innerHTML = '<div class="empty">Data belum tersedia.</div>';
    return;
  }

  if(rows[0] && rows[0].method !== undefined){
    const total = rows.reduce((s,r) => s + Number(r.count || 0), 0) || 1;
    el.innerHTML = '<div class="table-wrap"><table class="data">' +
      '<thead><tr>' +
        '<th>Metode Penemuan</th>' +
        '<th class="num">Jumlah</th>' +
        '<th class="num">Proporsi</th>' +
      '</tr></thead><tbody>' +
      rows.slice(0,12).map(r => {
        const cnt = Number(r.count || 0);
        return '<tr>' +
          '<td>' + esc(r.method) + '</td>' +
          '<td class="num">' + fmtNum(cnt, 0) + '</td>' +
          '<td class="num">' + fmtPct(cnt / total, 1) + '</td>' +
        '</tr>';
      }).join('') +
    '</tbody></table></div>';
    return;
  }

  el.innerHTML = '<div class="table-wrap scroll"><table class="data">' +
    '<thead><tr>' +
      '<th>Nama Planet</th>' +
      '<th>Metode Penemuan</th>' +
      '<th class="num">Periode (hari)</th>' +
      '<th class="num">Jari-jari (R⊕)</th>' +
      '<th class="num">Tahun</th>' +
    '</tr></thead><tbody>' +
    rows.slice(0,12).map(p => (
      '<tr>' +
        '<td>' + esc(pick(p,'pl_name','name') || '—') + '</td>' +
        '<td>' + esc(pick(p,'discoverymethod','method') || '—') + '</td>' +
        '<td class="num">' + fmtNum(pick(p,'pl_orbper','period'), 2) + '</td>' +
        '<td class="num">' + fmtNum(pick(p,'pl_rade','radius'), 2) + '</td>' +
        '<td class="num">' + esc(pick(p,'disc_year','year') || '—') + '</td>' +
      '</tr>'
    )).join('') +
  '</tbody></table></div>';
}

/* ---------- Diagnostic ---------- */
async function runDiagnostic(){
  const btn = document.getElementById('diag-btn');
  const banner = document.getElementById('diag-banner');
  if(btn) btn.disabled = true;
  showLoading('Sedang memeriksa koneksi ke layanan NASA…');
  try{
    const d = await api(API.diagnose, {method:'POST'});
    const ok = pick(d,'ok','reachable','connected','success');
    const ms = pick(d,'latency_ms','elapsed_ms','duration_ms') ??
      (d.elapsed_seconds !== undefined ? Math.round(Number(d.elapsed_seconds) * 1000) : undefined);
    const msg = pick(d,'message','detail') || (ok ? 'Koneksi ke arsip NASA tersedia.' : 'Koneksi ke arsip NASA mengalami gangguan.');
    if(banner){
      banner.innerHTML = '<div class="alert ' + (ok ? 'alert-success' : 'alert-warn') + '">' +
        '<div><strong>Hasil pemeriksaan koneksi:</strong> ' + esc(msg) +
        (ms !== undefined ? ' <span class="mono muted">(' + fmtNum(ms,0) + ' md)</span>' : '') + '</div>' +
      '</div>';
    }
    showToast(ok ? 'Aplikasi berhasil terhubung ke layanan NASA.' : 'Aplikasi belum berhasil terhubung ke layanan NASA.');
  }catch(e){
    if(banner){
      banner.innerHTML = '<div class="alert alert-error">Koneksi belum bisa diperiksa: ' + esc(e.message) + '</div>';
    }
  }finally{
    if(btn) btn.disabled = false;
    hideLoading();
  }
}

/* ---------- Refresh NASA & Train Model (with live progress modal) ---------- */
const REFRESH_STAGES = [
  {id: 'toi', label: '01 · Mengunduh kandidat TESS (TOI)'},
  {id: 'reference', label: '02 · Mengunduh katalog planet terkonfirmasi'},
  {id: 'snapshots', label: '03 · Menyimpan snapshot dan data mentah'},
  {id: 'cleaning', label: '04 · Membersihkan data dan menghitung fitur fisika'},
  {id: 'training', label: '05 · Melatih Random Forest dan decision trees'},
  {id: 'validation', label: '06 · Menghitung metrik dan confusion matrix'},
  {id: 'clustering', label: '07 · Menganalisis kelompok kemiripan'},
  {id: 'saving', label: '08 · Menyimpan model dan metadata'}
];
let _refreshPoll = null;
let _refreshRunning = false;

function openRefreshModal(){
  const modal = document.getElementById('refresh-modal');
  const sub = document.getElementById('refresh-sub');
  const fill = document.getElementById('refresh-bar-fill');
  const pct = document.getElementById('refresh-percent');
  const err = document.getElementById('refresh-error');
  const closeBtn = document.getElementById('refresh-close-btn');
  const stagesEl = document.getElementById('refresh-stages');
  const detailEl = document.getElementById('refresh-detail');
  const statsEl = document.getElementById('refresh-stats');
  const logEl = document.getElementById('refresh-log');
  const previewEl = document.getElementById('refresh-data-preview');
  if(!modal) return;

  if(sub) sub.textContent = 'Menghubungkan ke NASA Exoplanet Archive…';
  if(detailEl) detailEl.textContent = 'Aplikasi akan mengunduh dua tabel katalog, menyimpan snapshot, membersihkan record, membentuk fitur fisika, melatih model, mengevaluasi hasil, dan menyimpan bundle model.';
  if(statsEl) statsEl.innerHTML = '';
  if(logEl) logEl.innerHTML = '<div class="refresh-log-title">Jejak aktivitas proses</div><div class="small muted">Menunggu aktivitas pertama…</div>';
  if(previewEl) previewEl.innerHTML = '<div class="refresh-log-title">Pratinjau record yang baru diunduh</div><div class="small muted">Sampel data akan muncul setelah tabel NASA diterima.</div>';
  if(fill) fill.style.width = '2%';
  if(pct) pct.textContent = '2%';
  if(err){ err.classList.add('hidden'); err.textContent = ''; }
  if(closeBtn){ closeBtn.disabled = true; closeBtn.textContent = 'Sedang diproses…'; }

  if(stagesEl){
    stagesEl.innerHTML = REFRESH_STAGES.map(s =>
      '<div class="refresh-stage" data-stage="' + s.id + '">' +
        '<span class="refresh-stage-dot"></span>' +
        '<span>' + esc(s.label) + '</span>' +
      '</div>'
    ).join('');
  }

  modal.classList.add('show');
  modal.setAttribute('aria-hidden', 'false');
}

function closeRefreshModal(){
  if(_refreshRunning) return;
  const modal = document.getElementById('refresh-modal');
  if(!modal) return;
  modal.classList.remove('show');
  modal.setAttribute('aria-hidden', 'true');
  if(_refreshPoll){ clearInterval(_refreshPoll); _refreshPoll = null; }
}

function updateRefreshUI(p){
  const fill = document.getElementById('refresh-bar-fill');
  const pct = document.getElementById('refresh-percent');
  const sub = document.getElementById('refresh-sub');
  const err = document.getElementById('refresh-error');
  const closeBtn = document.getElementById('refresh-close-btn');
  const detailEl = document.getElementById('refresh-detail');
  const statsEl = document.getElementById('refresh-stats');
  const logEl = document.getElementById('refresh-log');
  const previewEl = document.getElementById('refresh-data-preview');

  const percent = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
  if(fill) fill.style.width = percent + '%';
  if(pct) pct.textContent = percent + '%';
  if(sub && p.message) sub.textContent = p.message;
  if(detailEl && p.detail) detailEl.textContent = p.detail;
  if(statsEl && p.stats){
    const preferred = [
      ['toi_records_downloaded','Record TOI'], ['reference_records_downloaded','Planet pembanding'],
      ['toi_clean_records','TOI setelah cleaning'], ['labeled_training_records','Data training berlabel'],
      ['training_records','Record training'], ['host_groups','Grup host/TIC'],
      ['cv_fold','Fold berjalan'], ['cv_total_folds','Total fold'],
      ['oof_predictions','Prediksi OOF'], ['trees','Decision trees'],
      ['cluster_samples','Sampel clustering'], ['features','Fitur model'],
      ['final_training_rows','Data model final']
    ];
    const shownKeys = new Set(preferred.map(([key]) => key));
    const chips = preferred.filter(([key]) => p.stats[key] !== undefined && p.stats[key] !== null)
      .map(([key,label]) => '<div class="refresh-stat"><span>' + esc(label) + '</span><b>' + esc(typeof p.stats[key] === 'number' ? fmtNum(p.stats[key], key.includes('seconds') ? 1 : 0) : String(p.stats[key])) + '</b></div>');
    for(const [key,value] of Object.entries(p.stats)){
      if(shownKeys.has(key) || value === null || value === undefined || typeof value === 'object' || chips.length >= 12) continue;
      chips.push('<div class="refresh-stat"><span>' + esc(key.replaceAll('_',' ')) + '</span><b>' + esc(typeof value === 'number' ? fmtNum(value, 1) : String(value)) + '</b></div>');
    }
    if(p.elapsed_seconds !== undefined) chips.push('<div class="refresh-stat"><span>Waktu berjalan</span><b>' + fmtNum(p.elapsed_seconds,1) + ' dtk</b></div>');
    statsEl.innerHTML = chips.join('');
  }
  if(logEl && Array.isArray(p.events) && p.events.length){
    logEl.innerHTML = '<div class="refresh-log-title">Jejak aktivitas proses</div>' + p.events.slice(-8).map(ev =>
      '<div class="refresh-log-item"><b>' + esc(String(ev.stage || '').toUpperCase()) + '</b><span>' + esc(ev.message || '') + '</span></div>'
    ).join('');
  }
  if(previewEl && Array.isArray(p.data_previews) && p.data_previews.length){
    previewEl.innerHTML = '<div class="refresh-log-title">Pratinjau record yang baru diunduh</div>' + p.data_previews.map(sample => {
      const cols = Array.isArray(sample.columns) ? sample.columns : [];
      const rows = Array.isArray(sample.rows) ? sample.rows : [];
      const body = rows.map(row => '<tr>' + cols.map(col => {
        const value = row[col];
        return '<td class="mono small">' + esc(value === null || value === undefined || value === '' ? '—' : (typeof value === 'number' ? fmtNum(value,3) : String(value))) + '</td>';
      }).join('') + '</tr>').join('');
      return '<div class="refresh-data-preview-card"><div class="refresh-data-preview-title">' + esc(sample.title || 'Snapshot') + ' · ' + fmtNum(sample.total_records || 0,0) + ' record</div>' +
        (cols.length && rows.length ? '<div class="table-wrap refresh-data-preview-table"><table class="data"><thead><tr>' + cols.map(col => '<th>' + esc(col) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>' : '<div class="small muted">Tidak ada record pratinjau.</div>') +
        '</div>';
    }).join('');
  }

  const idx = REFRESH_STAGES.findIndex(s => s.id === p.stage);
  document.querySelectorAll('.refresh-stage').forEach((el, i) => {
    el.classList.remove('active', 'done');
    if(p.ok === true){
      el.classList.add('done');
    } else if(idx !== -1){
      if(i < idx) el.classList.add('done');
      else if(i === idx) el.classList.add('active');
    }
  });

  if(p.ok === true){
    if(closeBtn){ closeBtn.disabled = false; closeBtn.textContent = 'Tutup · Lanjut ke aplikasi'; }
  } else if(p.ok === false){
    if(err && p.error){ err.textContent = localizeError(p.error); err.classList.remove('hidden'); }
    if(closeBtn){ closeBtn.disabled = false; closeBtn.textContent = 'Tutup'; }
  }
}

async function pollRefreshProgress(){
  try{
    const r = await fetch(API.refreshProgress);
    if(!r.ok) return;
    const p = await r.json();
    updateRefreshUI(p);
  }catch(_){}
}

async function refreshNASA(){
  if(_refreshRunning) return;
  _refreshRunning = true;
  const btn = document.getElementById('refresh-btn');
  if(btn) btn.disabled = true;
  openRefreshModal();

  _refreshPoll = setInterval(pollRefreshProgress, 900);

  try{
    const res = await api(API.refresh, {method:'POST'});
    clearInterval(_refreshPoll); _refreshPoll = null;
    updateRefreshUI({
      stage: 'done',
      message: res.message || 'Data NASA berhasil diperbarui dan model siap digunakan.',
      detail: 'Data mentah, snapshot, cleaning, evaluasi, clustering, dan model final selesai diproses. Contoh record yang diunduh tetap dapat dilihat di bawah.',
      data_previews: res.data_previews || [],
      percent: 100, ok: true
    });
    showToast('Data berhasil diperbarui. Model sekarang siap digunakan.');
    await loadStatus();
  }catch(e){
    clearInterval(_refreshPoll); _refreshPoll = null;
    updateRefreshUI({
      message: 'Data belum berhasil diperbarui.',
      percent: 0, ok: false, error: e.message
    });
    showToast('Data belum berhasil diperbarui. Periksa pesan di atas.');
  }finally{
    _refreshRunning = false;
    if(btn) btn.disabled = false;
  }
}

/* ---------- TIC lookup ---------- */
let _ticCache = [];
async function fetchTICs(){
  const ta = document.getElementById('tic-input');
  const out = document.getElementById('tic-results');
  const btn = document.getElementById('tic-fetch-btn');
  if(!ta || !out) return;

  const raw = ta.value.trim();
  if(!raw){
    out.innerHTML = '<div class="alert alert-warn">Masukkan minimal satu ID TIC terlebih dahulu.</div>';
    return;
  }
  const ids = raw.split(/[\s,;]+/).map(s => s.replace(/^TIC[-\s]*/i,'')).filter(Boolean);
  if(!ids.length){
    out.innerHTML = '<div class="alert alert-warn">Format ID TIC tidak valid.</div>';
    return;
  }

  if(btn) btn.disabled = true;
  showLoading('Sedang mencari data di arsip NASA…');
  try{
    const data = await api(API.lookupTIC, {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({tic_ids: ids})
    });
    const list = Array.isArray(data) ? data : (pick(data,'results','matches','items','objects') || []);
    const expanded = [];
    list.forEach(item => {
      if(Array.isArray(item.tois) && item.tois.length){
        item.tois.forEach(toi => expanded.push({...item, ...toi, found: true}));
      } else {
        expanded.push(item);
      }
    });
    _ticCache = expanded;
    if(!expanded.length){
      out.innerHTML = '<div class="empty">Tidak ada objek yang ditemukan untuk ID TIC tersebut.</div>';
      return;
    }
    renderTICResults(expanded);
    showToast(expanded.length + ' hasil ditemukan di katalog.');
  }catch(e){
    out.innerHTML = '<div class="alert alert-error">Pencarian data TIC belum berhasil: ' + esc(e.message) + '</div>';
  }finally{
    if(btn) btn.disabled = false;
    hideLoading();
  }
}

function renderTICResults(list){
  const out = document.getElementById('tic-results');
  if(!out) return;
  out.innerHTML = '<div class="table-wrap scroll"><table class="data">' +
    '<thead><tr>' +
      '<th>ID TIC</th>' +
      '<th>TOI</th>' +
      '<th>Status Katalog</th>' +
      '<th class="num">Periode (hari)</th>' +
      '<th class="num">Durasi (jam)</th>' +
      '<th class="num">Kedalaman (ppm)</th>' +
      '<th class="num">Jari-jari (R⊕)</th>' +
      '<th class="right">Aksi</th>' +
    '</tr></thead><tbody>' +
    list.map((item, idx) => {
      const f = item.features || item;
      const tic = pick(item,'tic_id','tid','tic') ?? '—';
      const toi = pick(item,'toi','toi_id','object_id','name') ?? '—';
      const disp = pick(item,'tfopwg_disp','disposition','status');
      const per = pick(f,'pl_orbper','period');
      const dur = pick(f,'pl_trandurh','duration');
      const dep = pick(f,'pl_trandep','depth');
      const rad = pick(f,'pl_rade','radius');
      const ok = item.found !== false && (per !== undefined || dur !== undefined || dep !== undefined || rad !== undefined);
      const errMsg = item.error || item.reason;
      return '<tr>' +
        '<td class="mono">' + esc(tic) + '</td>' +
        '<td class="mono">' + esc(toi) + '</td>' +
        '<td>' + (disp ? '<span class="badge badge-neutral">' + esc(disp) + '</span>' :
          (errMsg ? '<span class="cell-muted">' + esc(errMsg) + '</span>' : '—')) + '</td>' +
        '<td class="num">' + fmtNum(per, 2) + '</td>' +
        '<td class="num">' + fmtNum(dur, 2) + '</td>' +
        '<td class="num">' + fmtNum(dep, 0) + '</td>' +
        '<td class="num">' + fmtNum(rad, 2) + '</td>' +
        '<td class="right"><div class="table-actions">' +
          (ok ? '<button type="button" class="btn btn-secondary btn-sm" onclick="fillFromTIC(' + idx + ')">Isi Formulir</button>' +
                '<button type="button" class="btn btn-primary btn-sm" onclick="analyzeTIC(' + idx + ')">Analisis</button>'
              : '<span class="cell-muted">Tidak tersedia</span>') +
        '</div></td>' +
      '</tr>';
    }).join('') +
  '</tbody></table></div>';
}

function closeupTIC(idx){
  const item = _ticCache[idx];
  if(!item) return;
  fillFromTIC(idx);
  showToast('Objek katalog belum dianalisis. Jalankan analisis terlebih dahulu sebelum membuka visualisasi 3D.');
}

function fillFromTIC(idx){
  const item = _ticCache[idx];
  if(!item) return;
  const f = item.features || item;
  const tic = pick(item,'tic_id','tid','tic');
  const toi = pick(item,'toi','toi_id','object_id','name');

  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if(el) el.value = (v !== undefined && v !== null) ? v : '';
  };
  setVal('in-object_id', toi ? ('TOI ' + toi) : (tic ? ('TIC ' + tic) : ''));
  setVal('in-tic_id', tic || '');
  setVal('in-pl_orbper', pick(f,'pl_orbper','period'));
  setVal('in-pl_trandurh', pick(f,'pl_trandurh','duration'));
  setVal('in-pl_trandep', pick(f,'pl_trandep','depth'));
  setVal('in-pl_rade', pick(f,'pl_rade','radius'));
  setVal('in-pl_insol', pick(f,'pl_insol','insolation'));
  setVal('in-pl_eqt', pick(f,'pl_eqt','eq_temp'));
  setVal('in-st_tmag', pick(f,'st_tmag','tmag'));
  setVal('in-st_dist', pick(f,'st_dist','distance'));
  setVal('in-st_teff', pick(f,'st_teff','teff'));
  setVal('in-st_logg', pick(f,'st_logg','logg'));
  setVal('in-st_rad', pick(f,'st_rad','st_radius'));

  showToast('Angka dari katalog sudah dimasukkan ke formulir.');
  const form = document.getElementById('manual-form');
  if(form) form.scrollIntoView({behavior:'smooth', block:'start'});
}

async function analyzeTIC(idx){
  fillFromTIC(idx);
  await analyzeManual();
}

/* ---------- History ---------- */
async function loadHistory(){
  const el = document.getElementById('history-table');
  const badge = document.getElementById('history-count-badge');
  if(!el) return;
  try{
    const data = await api(API.history + '?limit=1000');
    const rows = Array.isArray(data) ? data : (pick(data,'rows','history','items','records') || []);
    _historyRows = rows;
    if(badge) badge.textContent = fmtNum(rows.length, 0);
    if(!rows.length){
      el.innerHTML = '<div class="empty">Belum ada riwayat. Setelah kamu memeriksa kandidat, hasilnya akan muncul di sini.</div>';
      renderStudioSpecimens();
      updateWorkflowLocks();
      return rows;
    }
    el.innerHTML = '<div class="table-wrap scroll"><table class="data">' +
      '<thead><tr>' +
        '<th>Waktu</th>' +
        '<th>Objek</th>' +
        '<th>Hasil</th>' +
        '<th class="num">Skor dukungan untuk kelompok planet</th>' +
        '<th class="num">Periode (hari)</th>' +
        '<th class="num">Jari-jari (R⊕)</th>' +
        '<th class="right">Visual &amp; Laporan</th>' +
      '</tr></thead><tbody>' +
      rows.slice(0, 50).map((r, rIdx) => {
        const ts = pick(r,'timestamp','analyzed_at','created_at','time');
        const id = pick(r,'identifier','object_id','tic_id','toi','name') || '—';
        const pred = pick(r,'prediction','label','classification');
        const prob = pick(r,'prob_planet_like','probability_planet','planet_probability','probability');
        const per = pick(r,'pl_orbper','period');
        const rad = pick(r,'pl_rade','radius');
        const repId = pick(r,'report_id','id');
        return '<tr>' +
          '<td class="mono small muted">' + esc(ts ? fmtDateTime(ts) : '—') + '</td>' +
          '<td class="mono">' + esc(id) + '</td>' +
          '<td>' + renderPredBadge(pred) + '</td>' +
          '<td class="num">' + (prob !== undefined && prob !== null ? fmtPct(prob, 1) : '—') + '</td>' +
          '<td class="num">' + fmtNum(per, 2) + '</td>' +
          '<td class="num">' + fmtNum(rad, 2) + '</td>' +
          '<td class="right"><div class="table-actions">' +
            '<button type="button" class="btn btn-accent-3d btn-sm" data-requires-review="true" onclick="openHistoryCloseup(' + rIdx + ')"' + (WORKFLOW_STATE.resultsReviewed ? '' : ' disabled aria-disabled="true"') + '>3D</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" onclick="openShareFromHistory(' + rIdx + ')">Bagikan</button>' +
            (repId ? '<a class="btn btn-ghost btn-sm" href="' + API.downloadReport + '?report_id=' + encodeURIComponent(repId) + '" download>JSON</a>' : '') +
          '</div></td>' +
        '</tr>';
      }).join('') +
    '</tbody></table></div>';
    renderStudioSpecimens();
    if(!lastReportData) await restoreLatestReportFromHistory(rows);
    updateWorkflowLocks();
    return rows;
  }catch(e){
    el.innerHTML = '<div class="empty">Riwayat belum berhasil dimuat: ' + esc(e.message) + '</div>';
    renderStudioSpecimens();
    updateWorkflowLocks();
    return [];
  }
}

async function restoreLatestReportFromHistory(rows){
  if(lastReportData || !Array.isArray(rows)) return false;
  for(const row of rows.slice(0, 25)){
    const id = String(row.report_id || '');
    if(!validReportId(id)) continue;
    try{
      const report = await api(API.downloadReport + '?report_id=' + encodeURIComponent(id));
      _restoringLatestReport = true;
      try{ renderReport(report.report || report); }
      finally{ _restoringLatestReport = false; }
      return true;
    }catch(_){}
  }
  return false;
}

function openHistoryCloseup(idx){
  if(!WORKFLOW_STATE.resultsReviewed){
    showToast('Selesaikan tinjauan hasil pada tahap 3 sebelum membuka visualisasi 3D.');
    return false;
  }
  const r = _historyRows[idx];
  if(!r || !validReportId(String(r.report_id || ''))) return false;
  openPlanetCloseupModal({
    ...r,
    name: r.identifier || r.tic_id || 'Objek Riwayat',
    object_id: r.identifier || r.tic_id || 'Objek Riwayat'
  });
}

async function clearHistory(){
  if(!confirm('Hapus semua riwayat analisis?')) return;
  showLoading('Sedang menghapus riwayat…');
  try{
    await api(API.historyClear, {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({confirm: 'yes'})
    });
    showToast('Riwayat pemeriksaan sudah dihapus.');
    lastReportData = null;
    lastReportPlanet = null;
    studioPlanetState = null;
    if(studioEngine) studioEngine.clearPlanet();
    if(modalEngine) modalEngine.clearPlanet();
    closePlanetCloseupModal();
    WORKFLOW_STATE.analysisComplete = false;
    WORKFLOW_STATE.resultsReviewed = false;
    WORKFLOW_STATE.currentReportId = null;
    try{ localStorage.removeItem(WORKFLOW_REVIEW_KEY); }catch(_){}
    const resultPanel = document.getElementById('result-panel');
    const resultPlaceholder = document.getElementById('result-placeholder');
    if(resultPanel){ resultPanel.innerHTML = ''; resultPanel.classList.add('hidden'); }
    if(resultPlaceholder) resultPlaceholder.classList.remove('hidden');
    await loadHistory();
    updateWorkflowLocks();
    switchPage('archive');
  }catch(e){
    showToast('Riwayat belum bisa dihapus: ' + e.message);
  }finally{
    hideLoading();
  }
}

/* ---------- Manual analysis ---------- */
async function analyzeManual(){
  const form = document.getElementById('manual-form');
  if(!form) return;

  const payload = {};
  const fields = [
    'object_id','tic_id',
    'pl_orbper','pl_trandurh','pl_trandep','pl_rade','pl_insol','pl_eqt',
    'st_tmag','st_dist','st_teff','st_logg','st_rad'
  ];
  fields.forEach(name => {
    const el = document.getElementById('in-' + name);
    if(!el) return;
    const v = el.value.trim();
    if(v === ''){ payload[name] = null; return; }
    if(name === 'object_id' || name === 'tic_id'){
      payload[name] = v;
    } else {
      const n = Number(v);
      payload[name] = isFinite(n) ? n : v;
    }
  });
  const thEl = document.getElementById('in-threshold');
  const th = thEl ? Number(thEl.value) : 0.60;
  payload.confidence_threshold = isFinite(th) ? th : 0.60;
  payload.threshold = payload.confidence_threshold;

  showLoading('Sedang memeriksa kandidat…');
  try{
    const report = await api(API.predict, {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify(payload)
    });
    renderReport(report);
    showToast('Selesai. Hasil pemeriksaan sudah muncul pada tahap 3.');
    await loadHistory();
    updateWorkflowLocks();
  }catch(e){
    const panel = document.getElementById('result-panel');
    if(panel){
      panel.innerHTML = '<div class="alert alert-error">Pemeriksaan belum berhasil: ' + esc(e.message) + '</div>';
      panel.scrollIntoView({behavior:'smooth', block:'start'});
    }
  }finally{
    hideLoading();
  }
}

function resetManualForm(){
  const form = document.getElementById('manual-form');
  if(!form) return;
  form.reset();
  const th = document.getElementById('in-threshold');
  if(th) th.value = '0.60';
  showToast('Semua kolom sudah dikosongkan.');
}

/* ---------- Render classification report + 3D Lihat dekat Preview ---------- */
function renderPredBadge(pred){
  if(!pred) return '<span class="badge badge-neutral">—</span>';
  const s = String(pred).toLowerCase();
  const isNotPlanet = s.includes('false') || s.includes('fp') || s.includes('positif palsu') || s.includes('bukan planet') || s.includes('sinyal bukan planet');
  if(isNotPlanet){
    return '<span class="badge badge-fp">Lebih mirip contoh bukan planet</span>';
  }
  if(s.includes('planet_like') || s === 'planet' || s === 'confirmed' || s.includes('mirip planet')){
    return '<span class="badge badge-planet">Lebih mirip contoh planet</span>';
  }
  if(s.includes('review') || s.includes('tinjau') || s === 'uncertain'){
    return '<span class="badge badge-review">Perlu Ditinjau</span>';
  }
  return '<span class="badge badge-neutral">' + esc(pred) + '</span>';
}


function setReport3DMode(mode, btn){
  if(btn){
    btn.parentElement.querySelectorAll('.cam-pill').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
  }
  if(reportEngine) reportEngine.setCameraMode(mode);
}

function toggleJSON(){
  const p = document.getElementById('json-panel');
  if(p) p.classList.toggle('hidden');
}

function copyJSON(){
  const p = document.getElementById('json-panel');
  if(!p) return;
  navigator.clipboard.writeText(p.textContent)
    .then(() => showToast('Data JSON berhasil disalin.'))
    .catch(() => showToast('Lihat data JSON belum berhasil disalin.'));
}

/* ---------- CSV upload ---------- */
function updateCSVFileInfo(){
  const inp = document.getElementById('csv-file');
  const info = document.getElementById('csv-file-info');
  const prev = document.getElementById('csv-preview');
  if(!inp || !info) return;
  const f = inp.files && inp.files[0];
  if(!f){
    info.classList.remove('show');
    info.textContent = '';
    if(prev) prev.innerHTML = '';
    return;
  }
  const kb = Math.max(1, Math.round(f.size / 1024));
  info.textContent = f.name + ' · ' + fmtNum(kb, 0) + ' KB';
  info.classList.add('show');

  const reader = new FileReader();
  reader.onload = ev => {
    const text = String(ev.target?.result || '');
    const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0).slice(0, 6);
    if(lines.length < 2 || !prev) return;
    const headers = lines[0].split(',').map(h => h.trim());
    const rows = lines.slice(1).map(l => l.split(','));
    prev.innerHTML =
      '<div class="small muted" style="margin-bottom:8px">Pratinjau (' + rows.length + ' baris pertama)</div>' +
      '<div class="table-wrap scroll"><table class="data">' +
        '<thead><tr>' + headers.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr></thead>' +
        '<tbody>' + rows.map(r =>
          '<tr>' + headers.map((_, i) => '<td class="mono small">' + esc((r[i] || '').trim()) + '</td>').join('') + '</tr>'
        ).join('') + '</tbody>' +
      '</table></div>';
  };
  reader.readAsText(f);
}

async function uploadCSV(){
  const inp = document.getElementById('csv-file');
  const out = document.getElementById('csv-result');
  const dl = document.getElementById('csv-download');
  if(!inp || !inp.files || !inp.files[0]){
    showToast('Pilih berkas CSV terlebih dahulu.');
    return;
  }
  const fd = new FormData();
  fd.append('file', inp.files[0]);

  showLoading('Sedang memeriksa data dalam berkas CSV…');
  try{
    const res = await api(API.predictCSV, {method:'POST', body: fd});
    const rows = Array.isArray(res) ? res : (pick(res,'preview','results','rows','predictions') || []);
    const downloadUrl = pick(res,'download_url');
    if(dl){
      if(downloadUrl){ dl.href = downloadUrl; dl.classList.remove('hidden'); }
      else { dl.classList.add('hidden'); }
    }
    if(out){
      if(!rows.length){
        out.innerHTML = '<div class="empty">Tidak ada hasil dari berkas CSV tersebut.</div>';
      } else {
        const summary = res.batch_summary || {};
        const counts = summary.prediction_counts || {};
        const evaluation = summary.evaluation || null;
        const metricCell = (label, value) => '<div class="batch-report-cell"><span>' + esc(label) + '</span><b>' + esc(value) + '</b></div>';
        let summaryHtml = '<div class="batch-report">' +
          '<div class="batch-report-title">Ringkasan statistik batch · seluruh baris yang diproses</div>' +
          '<div class="batch-report-grid">' +
            metricCell('Total input', fmtNum(summary.total_input_rows || res.n_rows || 0,0)) +
            metricCell('Berhasil dianalisis', fmtNum(summary.processed_rows || res.n_processed || rows.length,0)) +
            metricCell('Dilewati', fmtNum(summary.skipped_rows || 0,0)) +
            metricCell('Gagal', fmtNum(summary.error_rows || 0,0)) +
            metricCell('Planet-like', fmtNum(counts.planet_like || 0,0)) +
            metricCell('False-positive-like', fmtNum(counts.false_positive_like || 0,0)) +
            metricCell('Perlu ditinjau', fmtNum(counts.requires_review || 0,0)) +
            metricCell('Rata-rata skor planet', summary.planet_score_mean == null ? '—' : fmtPct(summary.planet_score_mean,1)) +
          '</div>' +
          '<div class="batch-report-note">Median skor planet: ' + (summary.planet_score_median == null ? '—' : fmtPct(summary.planet_score_median,1)) +
          ' · Rentang skor: ' + (summary.planet_score_min == null ? '—' : fmtPct(summary.planet_score_min,1)) + ' – ' + (summary.planet_score_max == null ? '—' : fmtPct(summary.planet_score_max,1)) +
          ' · Rata-rata voting pohon untuk planet: ' + (summary.tree_planet_vote_mean == null ? '—' : fmtPct(summary.tree_planet_vote_mean,1)) + '</div>';
        if(evaluation && summary.confusion_matrix){
          const cm = summary.confusion_matrix;
          summaryHtml +='<div class="batch-confusion"><div class="batch-report-title">Confusion matrix batch · label katalog vs prediksi tegas</div>' +
            '<div class="small muted">' + fmtNum(evaluation.evaluated_records,0) + ' record dievaluasi dari ' + fmtNum(evaluation.catalog_labeled_records,0) + ' record yang memiliki label katalog; prediksi yang berstatus Perlu Ditinjau tidak dimasukkan.</div>' +
            '<div class="table-wrap"><table class="data"><thead><tr><th>Label aktual ↓ / Prediksi →</th><th class="num">Bukan planet</th><th class="num">Planet</th></tr></thead><tbody>' +
              '<tr><th>Bukan planet</th><td class="num">' + fmtNum(cm[0][0],0) + '</td><td class="num">' + fmtNum(cm[0][1],0) + '</td></tr>' +
              '<tr><th>Planet</th><td class="num">' + fmtNum(cm[1][0],0) + '</td><td class="num">' + fmtNum(cm[1][1],0) + '</td></tr>' +
            '</tbody></table></div><div class="batch-report-note">Accuracy ' + fmtPct(evaluation.accuracy,1) +
            ' · Balanced accuracy ' + fmtPct(evaluation.balanced_accuracy,1) + ' · Precision ' + fmtPct(evaluation.precision,1) +
            ' · Recall ' + fmtPct(evaluation.recall,1) + ' · Macro F1 ' + fmtPct(evaluation.macro_f1,1) + '</div></div>';
        } else {
          summaryHtml += '<div class="batch-report-note">' + esc(summary.evaluation_note || 'Matriks evaluasi memerlukan label aktual dari katalog.') + '</div>';
        }
        summaryHtml += '</div>';
        out.innerHTML =
          '<div class="alert alert-success">Pemeriksaan selesai untuk ' + fmtNum(res.n_processed || rows.length, 0) + ' baris data. ' + fmtNum(res.n_skipped || 0,0) + ' baris dilewati dan ' + fmtNum(res.n_errors || 0,0) + ' baris gagal.</div>' +
          summaryHtml +
          '<div class="table-wrap scroll"><table class="data">' +
            '<thead><tr>' +
              '<th>Objek</th>' +
              '<th>Hasil</th>' +
              '<th class="num">Skor dukungan untuk kelompok planet</th>' +
            '</tr></thead><tbody>' +
            rows.slice(0, 100).map(r => {
              const id = pick(r,'identifier','object_id','tic_id','toi','name') || '—';
              const pred = pick(r,'prediction','label','classification');
              const prob = pick(r,'probability_planet_like','probability_planet','planet_probability','probability');
              return '<tr>' +
                '<td class="mono">' + esc(id) + '</td>' +
                '<td>' + renderPredBadge(pred) + '</td>' +
                '<td class="num">' + (prob !== undefined && prob !== null ? fmtPct(prob, 1) : '—') + '</td>' +
              '</tr>';
            }).join('') +
          '</tbody></table></div>' +
          '<div class="small muted" style="margin-top:7px;">Pratinjau layar menampilkan maksimal 100 hasil pertama. Gunakan tombol unduh CSV untuk memperoleh seluruh hasil hingga 2.000 baris.</div>';
      }
    }
    showToast('Pemeriksaan batch selesai. Statistik dan hasil seluruh baris sudah disimpan; unduh CSV untuk melihat semua record.');
    lastReportData = null;
    lastReportPlanet = null;
    WORKFLOW_STATE.analysisComplete = false;
    WORKFLOW_STATE.resultsReviewed = false;
    WORKFLOW_STATE.currentReportId = null;
    try{ localStorage.removeItem(WORKFLOW_REVIEW_KEY); }catch(_){}
    await loadHistory();
    updateWorkflowLocks();
  }catch(e){
    if(out) out.innerHTML = '<div class="alert alert-error">Berkas CSV belum berhasil diproses: ' + esc(e.message) + '</div>';
  }finally{
    hideLoading();
  }
}

/* ---------- Drag & drop CSV ---------- */
(function initCSVDrop(){
  const drop = document.getElementById('csv-drop');
  const inp = document.getElementById('csv-file');
  if(!drop || !inp) return;
  ['dragenter','dragover'].forEach(ev => drop.addEventListener(ev, e => {
    e.preventDefault(); e.stopPropagation(); drop.classList.add('dragover');
  }));
  ['dragleave','drop'].forEach(ev => drop.addEventListener(ev, e => {
    e.preventDefault(); e.stopPropagation(); drop.classList.remove('dragover');
  }));
  drop.addEventListener('drop', e => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if(files && files.length){ inp.files = files; updateCSVFileInfo(); }
  });
})();

/* ---------- Init ---------- */
document.addEventListener('keydown', e => {
  if(e.key === 'Escape'){
    closeQRScannerModal();
    closeSharePlanetModal();
    closePlanetCloseupModal();
    closeRefreshModal();
  }
  if(e.key === 'Enter' && e.target && e.target.classList && e.target.classList.contains('nav-item')){
    e.target.click();
  }
});


function dismissSplash(){
  const splash = document.getElementById('splash-screen');
  if(!splash || splash.classList.contains('is-hidden')) return;
  splash.classList.add('is-hidden');
  setTimeout(() => { splash.style.display = 'none'; }, 550);
}


/* =========================================================
   QR SCANNER FOR TIC ID SEARCH
   ========================================================= */
let _qrScanner = null;
let _qrRunning = false;
let _qrCurrentMode = 'camera';
let _qrCameras = [];
let _qrLastDecoded = '';
let _qrLastDecodedAt = 0;
let _lastReportSharePayload = null;

function setQRStatus(msg, state){
  const el = document.getElementById('qr-scan-status');
  if(!el) return;
  el.textContent = msg;
  el.className = 'qr-scan-status' + (state ? (' ' + state) : '');
}

function extractTicIdsFromQrText(rawText){
  const text = String(rawText || '').trim();
  if(!text) return {ticIds: [], shareId: null, raw: text};

  const found = [];
  const pushClean = (val) => {
    const cleaned = String(val || '').trim().toUpperCase().replace(/^TIC[\s:-]*/i, '').replace(/\.0$/, '');
    if(/^\d{5,12}$/.test(cleaned)){
      const norm = cleaned.replace(/^0+/, '') || '0';
      if(found.indexOf(norm) === -1) found.push(norm);
    }
  };

  let shareId = null;

  // 1. Check URL format (including our /share/<id>?tic=...)
  if(/^https?:\/\//i.test(text) || text.startsWith('/share/')){
    try{
      const url = new URL(text, window.location.origin);
      const qTic = url.searchParams.get('tic') || url.searchParams.get('tic_id') || url.searchParams.get('tid');
      if(qTic){
        qTic.split(/[\s,;]+/).forEach(pushClean);
      }
      const mShare = url.pathname.match(/\/share\/([0-9a-zA-Z_-]{6,40})/);
      if(mShare) shareId = mShare[1];
    }catch(_){}
  }

  // 2. Check JSON format
  if(text.startsWith('{') || text.startsWith('[')){
    try{
      const obj = JSON.parse(text);
      const collect = (node) => {
        if(!node) return;
        if(Array.isArray(node)){ node.forEach(collect); return; }
        if(typeof node === 'object'){
          ['tic_id','tid','tic','TIC','TIC_ID'].forEach(k => {
            if(node[k] !== undefined && node[k] !== null) pushClean(node[k]);
          });
          if(Array.isArray(node.tic_ids)) node.tic_ids.forEach(pushClean);
          if(node.share_id && !shareId) shareId = String(node.share_id);
        } else {
          pushClean(node);
        }
      };
      collect(obj);
    }catch(_){}
  }

  // 3. Explicit TIC prefix matches: "TIC 261136712", "TIC-261136712", "TIC:261136712"
  const prefixRe = /\bTIC[\s:_-]*(\d{5,12})\b/gi;
  let m;
  while((m = prefixRe.exec(text)) !== null){
    pushClean(m[1]);
  }

  // 4. Plain numeric tokens if nothing matched yet (excluding URLs without tic param)
  if(!found.length && !/^https?:\/\//i.test(text)){
    const numRe = /\b(\d{5,12})\b/g;
    while((m = numRe.exec(text)) !== null){
      pushClean(m[1]);
    }
  }

  return {ticIds: found, shareId, raw: text};
}

async function handleQRDecoded(decodedText){
  const now = Date.now();
  if(decodedText === _qrLastDecoded && (now - _qrLastDecodedAt) < 2500){
    return;
  }
  _qrLastDecoded = decodedText;
  _qrLastDecodedAt = now;

  const parsed = extractTicIdsFromQrText(decodedText);

  // If QR points to a shared planet link without explicit ?tic=, resolve via API
  if(!parsed.ticIds.length && parsed.shareId){
    setQRStatus('Kode QR berisi tautan planet ditemukan (/share/' + parsed.shareId + '). Mengambil data TIC…', 'ok');
    try{
      const res = await api(API.share + '/' + encodeURIComponent(parsed.shareId));
      const sh = res.share;
      if(sh && sh.tic_id){
        parsed.ticIds.push(String(sh.tic_id));
      } else if(sh){
        await closeQRScannerModal();
        openPlanetCloseupModal({...sh, _isSharedView: true});
        showToast('Membuka planet yang dibagikan dari QR');
        return;
      }
    }catch(_){}
  }

  if(!parsed.ticIds.length){
    setQRStatus('QR terbaca ("' + decodedText.slice(0, 80) + '"), tetapi tidak ditemukan angka TIC ID yang valid (5–12 digit).', 'err');
    return;
  }

  setQRStatus('Nomor TIC ditemukan: ' + parsed.ticIds.join(', '), 'ok');

  const ta = document.getElementById('tic-input');
  if(ta){
    const existing = ta.value.trim();
    const existingIds = existing ? existing.split(/[\s,;]+/).map(s => s.replace(/^TIC[-\s]*/i, '')).filter(Boolean) : [];
    const merged = [...parsed.ticIds];
    existingIds.forEach(id => {
      if(merged.indexOf(id) === -1) merged.push(id);
    });
    ta.value = parsed.ticIds.join('\n');
    ta.focus();
  }

  const autoSearch = document.getElementById('qr-auto-search')?.checked !== false;
  await closeQRScannerModal();
  switchPage('analysis');
  if(typeof switchInputMethod==='function') switchInputMethod('tic');
  showToast('QR terbaca: TIC ' + parsed.ticIds.join(', '));

  if(autoSearch){
    setTimeout(() => fetchTICs(), 180);
  }
}

async function openQRScannerModal(){
  const modal = document.getElementById('qr-scanner-modal');
  if(!modal) return;
  modal.classList.add('show');
  modal.setAttribute('aria-hidden', 'false');
  _qrLastDecoded = '';
  switchQRMode('camera');
}

async function closeQRScannerModal(){
  await stopQRCamera();
  const modal = document.getElementById('qr-scanner-modal');
  if(!modal) return;
  modal.classList.remove('show');
  modal.setAttribute('aria-hidden', 'true');
}

function switchQRMode(mode){
  _qrCurrentMode = mode;
  const camPane = document.getElementById('qr-camera-pane');
  const filePane = document.getElementById('qr-file-pane');
  const tabCam = document.getElementById('qr-tab-camera');
  const tabFile = document.getElementById('qr-tab-file');

  if(mode === 'camera'){
    if(camPane) camPane.classList.remove('hidden');
    if(filePane) filePane.classList.add('hidden');
    if(tabCam){ tabCam.className = 'btn btn-primary btn-sm'; }
    if(tabFile){ tabFile.className = 'btn btn-secondary btn-sm'; }
    populateQRCamerasAndStart();
  } else {
    stopQRCamera();
    if(camPane) camPane.classList.add('hidden');
    if(filePane) filePane.classList.remove('hidden');
    if(tabCam){ tabCam.className = 'btn btn-secondary btn-sm'; }
    if(tabFile){ tabFile.className = 'btn btn-primary btn-sm'; }
    setQRStatus('Pilih gambar QR (PNG/JPG) yang berisi nomor TIC.', '');
  }
}

async function populateQRCamerasAndStart(){
  if(typeof window.Html5Qrcode === 'undefined'){
    setQRStatus('Fitur pemindai QR belum siap. Periksa koneksi internet atau masukkan nomor TIC secara manual.', 'err');
    return;
  }
  const sel = document.getElementById('qr-camera-select');
  setQRStatus('Meminta izin untuk menggunakan kamera…', '');
  try{
    const devices = await Html5Qrcode.getCameras();
    _qrCameras = devices || [];
    if(sel){
      if(_qrCameras.length){
        sel.innerHTML = _qrCameras.map((d, idx) =>
          '<option value="' + esc(d.id) + '">' + esc(d.label || ('Kamera ' + (idx + 1))) + '</option>'
        ).join('');
        // Prefer back/environment camera when available
        const rear = _qrCameras.find(d => /back|rear|environment/i.test(d.label || ''));
        if(rear) sel.value = rear.id;
      } else {
        sel.innerHTML = '<option value="">Kamera tidak ditemukan</option>';
      }
    }
    if(!_qrCameras.length){
      setQRStatus('Kamera tidak ditemukan. Kamu bisa memilih tab "Unggah gambar QR" untuk memindai dari gambar.', 'err');
      return;
    }
    await startQRCamera();
  }catch(err){
    const msg = String(err && err.message ? err.message : err);
    setQRStatus('Akses kamera ditolak atau tidak tersedia (' + msg + '). Gunakan tab "Unggah gambar QR" atau izinkan kamera pada browser.', 'err');
  }
}

async function startQRCamera(){
  if(typeof window.Html5Qrcode === 'undefined') return;
  if(_qrRunning) await stopQRCamera();

  const sel = document.getElementById('qr-camera-select');
  const cameraId = sel && sel.value ? sel.value : {facingMode: 'environment'};

  try{
    if(!_qrScanner){
      _qrScanner = new Html5Qrcode('qr-reader');
    }
    setQRStatus('Kamera aktif. Arahkan ke kode QR yang berisi nomor TIC…', '');
    await _qrScanner.start(
      cameraId,
      {fps: 10, qrbox: {width: 230, height: 230}, aspectRatio: 1.333},
      (decodedText) => { handleQRDecoded(decodedText); },
      () => {}
    );
    _qrRunning = true;
  }catch(err){
    _qrRunning = false;
    setQRStatus('Kamera gagal dijalankan: ' + (err?.message || err) + '. Coba pilih kamera lain atau unggah gambar QR.', 'err');
  }
}

async function restartQRCamera(){
  if(_qrCurrentMode !== 'camera') return;
  await startQRCamera();
}

async function stopQRCamera(){
  if(_qrScanner && _qrRunning){
    try{
      await _qrScanner.stop();
    }catch(_){}
    _qrRunning = false;
  }
}

async function scanQRFromFile(file){
  if(!file) return;
  setQRStatus('Sedang membaca kode QR dari gambar "' + file.name + '"…', '');

  // Try Html5Qrcode.scanFile first
  if(typeof window.Html5Qrcode !== 'undefined'){
    try{
      if(!_qrScanner) _qrScanner = new Html5Qrcode('qr-reader');
      if(_qrRunning) await stopQRCamera();
      const decoded = await _qrScanner.scanFile(file, false);
      await handleQRDecoded(decoded);
      return;
    }catch(_){
      // Fall through to native BarcodeDetector if available
    }
  }

  // Fallback: native browser BarcodeDetector API
  if('BarcodeDetector' in window){
    try{
      const detector = new window.BarcodeDetector({formats: ['qr_code']});
      const bmp = await createImageBitmap(file);
      const codes = await detector.detect(bmp);
      if(codes && codes.length && codes[0].rawValue){
        await handleQRDecoded(codes[0].rawValue);
        return;
      }
    }catch(_){}
  }

  setQRStatus('Kode QR belum terbaca. Coba gunakan gambar yang lebih tajam, kontras, dan tidak terpotong.', 'err');
  const inp = document.getElementById('qr-image-input');
  if(inp) inp.value = '';
}

(function initQRFileDrop(){
  const drop = document.getElementById('qr-file-drop');
  if(!drop) return;
  ['dragenter','dragover'].forEach(ev => drop.addEventListener(ev, e => {
    e.preventDefault(); e.stopPropagation(); drop.classList.add('dragover');
  }));
  ['dragleave','drop'].forEach(ev => drop.addEventListener(ev, e => {
    e.preventDefault(); e.stopPropagation(); drop.classList.remove('dragover');
  }));
  drop.addEventListener('drop', e => {
    const files = e.dataTransfer && e.dataTransfer.files;
    if(files && files.length){ scanQRFromFile(files[0]); }
  });
})();

/* =========================================================
   SHARE PLANET FROM HISTORY / REPORT / 3D CLOSE-UP
   ========================================================= */
let _activeSharePlanet = null;
let _activeShareRecord = null;
let _activeShareUrl = '';

function openShareFromHistory(idx){
  const r = _historyRows[idx];
  if(!r) return;
  openSharePlanetModal({
    ...r,
    name: r.identifier || (r.tic_id ? ('TIC ' + r.tic_id) : 'Objek Riwayat'),
    identifier: r.identifier || (r.tic_id ? ('TIC ' + r.tic_id) : 'Objek Riwayat'),
    source: r.source || 'history'
  });
}

function openShareFromReport(){
  openSharePlanetModal(_lastReportSharePayload || currentCloseupPlanet);
}

function buildShareSummaryText(){
  const p = _activeShareRecord || _activeSharePlanet || {};
  const phys = classifyExoplanetPhysics(p);
  const name = p.identifier || p.name || 'Kandidat eksoplanet';
  const lines = ['[Eksoplanet · Catatan Riset NASA TESS]'];
  lines.push('Objek: ' + name + (p.tic_id ? (' (TIC ' + p.tic_id + ')') : ''));
  if(p.prediction){
    const rawPrediction = String(p.prediction).toLowerCase();
    const isNotPlanet = rawPrediction.includes('false') || rawPrediction.includes('palsu') || rawPrediction.includes('bukan planet');
    const predText = isNotPlanet ? 'Lebih mirip contoh bukan planet' : (rawPrediction.includes('planet') ? 'Lebih mirip contoh planet' : 'Perlu Ditinjau');
    const probPart = (p.prob_planet_like !== undefined && p.prob_planet_like !== null && isFinite(Number(p.prob_planet_like)))
      ? (' (' + fmtPct(p.prob_planet_like, 1) + ')') : '';
    lines.push('Hasil klasifikasi model: ' + predText + probPart);
  }
  lines.push('Perkiraan kelompok ukuran planet: ' + phys.planetType + ' · ' + phys.thermalZone);
  lines.push('Parameter: R=' + fmtNum(phys.rade, 2) + ' R⊕ | Teq=' + fmtNum(phys.eqt, 0) + ' K | P=' + fmtNum(phys.orbper, 2) + ' hari | Depth=' + fmtNum(phys.displayDepthPpm, 0) + ' ppm');
  if(p.note) lines.push('Catatan: "' + p.note + '"');
  if(_activeShareUrl) lines.push('Lihat 3D Interaktif: ' + _activeShareUrl);
  return lines.join('\n');
}

function renderShareModalUI(){
  const p = _activeShareRecord || _activeSharePlanet || {};
  const phys = classifyExoplanetPhysics(p);
  const name = p.identifier || p.name || 'Kandidat eksoplanet';

  const titleEl = document.getElementById('share-modal-title');
  if(titleEl) titleEl.textContent = 'Bagikan · ' + name;

  const sumEl = document.getElementById('share-planet-summary');
  if(sumEl){
    const probHtml = (p.prob_planet_like !== undefined && p.prob_planet_like !== null && isFinite(Number(p.prob_planet_like)))
      ? ('<div class="kv"><span>Skor dukungan untuk kelompok planet (RF)</span><span>' + fmtPct(p.prob_planet_like, 1) + '</span></div>') : '';
    sumEl.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px;">' +
        '<div>' +
          '<div class="section-eyebrow" style="margin-bottom:2px;">' + (p.tic_id ? ('TIC ' + esc(p.tic_id)) : 'KANDIDAT EKSOPLANET') + '</div>' +
          '<div style="font-family:var(--font-serif);font-size:21px;color:#2b2730;line-height:1.15;">' + esc(name) + '</div>' +
        '</div>' +
        (p.prediction ? renderPredBadge(p.prediction) : '<span class="badge badge-neutral">' + esc(phys.planetType) + '</span>') +
      '</div>' +
      probHtml +
      '<div class="kv"><span>Perkiraan kelompok ukuran planet</span><span>' + esc(phys.planetType) + '</span></div>' +
      '<div class="kv"><span>Perkiraan suhu dan kondisi termal</span><span>' + esc(phys.thermalZone) + '</span></div>' +
      '<div class="kv"><span>Jari-jari / Suhu / Periode</span><span>' + fmtNum(phys.rade, 2) + ' R⊕ · ' + fmtNum(phys.eqt, 0) + ' K · ' + fmtNum(phys.orbper, 2) + ' h</span></div>' +
      '<div class="kv"><span>Kedalaman transit</span><span>' + fmtNum(phys.displayDepthPpm, 0) + ' ppm</span></div>';
  }

  const urlInp = document.getElementById('share-url-input');
  if(urlInp) urlInp.value = _activeShareUrl || 'Membuat tautan…';

  // Update social share links
  const text = buildShareSummaryText();
  const encText = encodeURIComponent(text);
  const encUrl = encodeURIComponent(_activeShareUrl || window.location.href);
  const encSubj = encodeURIComponent('Eksoplanet ' + name + ' · Visualisasi 3D & Klasifikasi');

  const wa = document.getElementById('share-wa-link');
  const tg = document.getElementById('share-tg-link');
  const xl = document.getElementById('share-x-link');
  const ml = document.getElementById('share-mail-link');
  if(wa) wa.href = 'https://wa.me/?text=' + encText;
  if(tg) tg.href = 'https://t.me/share/url?url=' + encUrl + '&text=' + encodeURIComponent('Lihat eksoplanet ' + name + ' dalam 3D!');
  if(xl) xl.href = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent('Eksplorasi eksoplanet ' + name + ' (' + phys.planetType + ') secara 3D:') + '&url=' + encUrl;
  if(ml) ml.href = 'mailto:?subject=' + encSubj + '&body=' + encText;

  const nativeBtn = document.getElementById('share-native-btn');
  if(nativeBtn){
    nativeBtn.style.display = navigator.share ? '' : 'none';
  }

  // Generate QR code encoding the shareable URL (which includes ?tic=... for Pindai QR TIC compatibility)
  const qrBox = document.getElementById('share-qr-container');
  const qrCap = document.getElementById('share-qr-caption');
  if(qrBox){
    qrBox.innerHTML = '';
    const qrPayload = _activeShareUrl || (p.tic_id ? ('TIC ' + p.tic_id) : window.location.href);
    if(typeof window.QRCode !== 'undefined'){
      try{
        new window.QRCode(qrBox, {
          text: qrPayload,
          width: 154,
          height: 154,
          colorDark: '#29262d',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel.M
        });
      }catch(_){
        qrBox.innerHTML = '<span class="mono small muted">QR tidak tersedia</span>';
      }
    } else {
      qrBox.innerHTML = '<span class="mono small muted">QR memerlukan koneksi CDN</span>';
    }
  }
  if(qrCap){
    qrCap.textContent = p.tic_id
      ? ('QR memuat tautan 3D & TIC ' + p.tic_id + ' (dapat dipindai langsung lewat Pindai QR TIC).')
      : 'Pindai QR ini untuk membuka tampilan Tampilan 3D planet ini.';
  }
}

async function createOrUpdateShareLink(noteText){
  if(!_activeSharePlanet) return;
  const payload = {
    ..._activeSharePlanet,
    share_id: _activeShareRecord ? _activeShareRecord.share_id : undefined,
    note: noteText !== undefined ? noteText : (document.getElementById('share-note-input')?.value || '').trim()
  };
  try{
    const res = await api(API.share, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload)
    });
    _activeShareRecord = res.planet || {...payload, share_id: res.share_id};
    _activeShareUrl = res.share_url || (window.location.origin + res.share_path);
    renderShareModalUI();
  }catch(e){
    showToast('Tautan belum berhasil dibuat: ' + e.message);
  }
}

async function openSharePlanetModal(planetObj){
  const candidate = planetObj || currentCloseupPlanet || lastReportPlanet;
  const candidateId = candidate ? String(candidate.report_id || '') : '';
  if(!candidate || !validReportId(candidateId)){
    showToast('Hanya hasil analisis tersimpan yang dapat dibagikan.');
    return false;
  }
  const savedRecord = getAnalyzedPlanetRows().find(row => String(row.report_id || '') === candidateId);
  if(!savedRecord){
    showToast('Hasil ini belum tercatat pada daftar riwayat analisis aplikasi.');
    return false;
  }
  _activeSharePlanet = {...candidate, ...savedRecord, report_id:candidateId};
  _activeShareRecord = null;
  _activeShareUrl = '';

  const noteInp = document.getElementById('share-note-input');
  if(noteInp) noteInp.value = _activeSharePlanet.note || '';

  const modal = document.getElementById('share-planet-modal');
  if(!modal) return;
  modal.classList.add('show');
  modal.setAttribute('aria-hidden', 'false');

  renderShareModalUI();
  await createOrUpdateShareLink(noteInp ? noteInp.value.trim() : '');
}

function closeSharePlanetModal(){
  const modal = document.getElementById('share-planet-modal');
  if(!modal) return;
  modal.classList.remove('show');
  modal.setAttribute('aria-hidden', 'true');
}

async function regenerateShareWithNote(){
  const btn = document.getElementById('share-save-note-btn');
  if(btn) btn.disabled = true;
  try{
    const note = (document.getElementById('share-note-input')?.value || '').trim();
    await createOrUpdateShareLink(note);
    showToast('Catatan & tautan berbagi diperbarui');
  }finally{
    if(btn) btn.disabled = false;
  }
}

function copyShareLink(){
  if(!_activeShareUrl) return;
  navigator.clipboard.writeText(_activeShareUrl)
    .then(() => showToast('Tautan planet disalin ke papan klip'))
    .catch(() => {
      const inp = document.getElementById('share-url-input');
      if(inp){ inp.select(); document.execCommand('copy'); showToast('Tautan disalin'); }
    });
}

function copyShareSummaryText(){
  const txt = buildShareSummaryText();
  navigator.clipboard.writeText(txt)
    .then(() => showToast('Ringkasan planet disalin'))
    .catch(() => showToast('Ringkasan belum berhasil disalin.'));
}

async function triggerNativeShare(){
  if(!navigator.share) return;
  const p = _activeShareRecord || _activeSharePlanet || {};
  try{
    await navigator.share({
      title: (p.identifier || p.name || 'Eksoplanet') + ' · Eksoplanet 3D',
      text: buildShareSummaryText(),
      url: _activeShareUrl || window.location.href
    });
  }catch(_){}
}

function downloadShareQRPNG(){
  const box = document.getElementById('share-qr-container');
  if(!box) return;
  const canvas = box.querySelector('canvas');
  const img = box.querySelector('img');
  let dataUrl = '';
  if(canvas){
    dataUrl = canvas.toDataURL('image/png');
  } else if(img && img.src){
    dataUrl = img.src;
  }
  if(!dataUrl){
    showToast('QR Code belum tersedia');
    return;
  }
  const p = _activeShareRecord || _activeSharePlanet || {};
  const safeName = String(p.tic_id || p.identifier || 'planet').replace(/[^a-zA-Z0-9_-]+/g, '_');
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = 'qr_eksoplanet_' + safeName + '.png';
  a.click();
  showToast('QR Code diunduh');
}

function downloadShareCardPNG(){
  const p = _activeShareRecord || _activeSharePlanet || {};
  const phys = classifyExoplanetPhysics(p);
  const name = p.identifier || p.name || 'Kandidat eksoplanet';

  const W = 1080, H = 620;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');

  // Archival paper background
  ctx.fillStyle = '#e9e5dc';
  ctx.fillRect(0, 0, W, H);

  // Subtle engineering grid
  ctx.strokeStyle = 'rgba(48, 42, 51, 0.05)';
  ctx.lineWidth = 1;
  for(let gx = 0; gx < W; gx += 28){ ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke(); }
  for(let gy = 0; gy < H; gy += 28){ ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke(); }

  // Outer card border & top accent
  ctx.fillStyle = '#f8f5ed';
  ctx.fillRect(28, 28, W - 56, H - 56);
  ctx.strokeStyle = '#29262d';
  ctx.lineWidth = 2;
  ctx.strokeRect(28, 28, W - 56, H - 56);
  ctx.fillStyle = '#29262d';
  ctx.fillRect(28, 28, W - 56, 52);

  // Header bar text
  ctx.fillStyle = '#c4d36c';
  ctx.font = '600 13px "IBM Plex Mono", monospace';
  ctx.fillText('EKSOPLANET · CATATAN RISET & OBSERVATORIUM 3D', 50, 59);
  ctx.fillStyle = '#d4ccd4';
  ctx.textAlign = 'right';
  ctx.fillText(p.tic_id ? ('NASA TESS · TIC ' + p.tic_id) : 'NASA TESS / TOI ARCHIVE', W - 50, 59);
  ctx.textAlign = 'left';

  // Left dark planet plate
  const px = 54, py = 104, pw = 340, ph = 340;
  ctx.fillStyle = '#18161c';
  ctx.fillRect(px, py, pw, ph);
  ctx.strokeStyle = 'rgba(42,37,45,0.45)';
  ctx.strokeRect(px, py, pw, ph);

  // Stars in plate
  ctx.fillStyle = 'rgba(245,241,232,0.55)';
  for(let i = 0; i < 42; i++){
    const sx = px + 14 + ((i * 73) % (pw - 28));
    const sy = py + 14 + ((i * 131) % (ph - 28));
    ctx.fillRect(sx, sy, (i % 3 === 0) ? 2 : 1, (i % 3 === 0) ? 2 : 1);
  }

  // Stylized planet sphere inside plate
  const cx = px + pw / 2, cy = py + ph / 2, r = 104;
  const hexAtm = '#' + phys.atmosColor.toString(16).padStart(6, '0');
  const glow = ctx.createRadialGradient(cx, cy, r * 0.85, cx, cy, r * 1.32);
  glow.addColorStop(0, hexAtm + 'aa');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.beginPath(); ctx.arc(cx, cy, r * 1.32, 0, Math.PI * 2); ctx.fill();

  const bodyGrad = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.32, r * 0.12, cx, cy, r);
  const styleColors = {
    lava: ['#ff8a47', '#782616', '#1e1010'],
    arid: ['#e8b074', '#9e5d38', '#331c13'],
    ice: ['#e8f6ff', '#8abbd8', '#2a4259'],
    subneptune: ['#82e2e8', '#368aa8', '#152d42'],
    icegiant: ['#7aa4f0', '#355fb8', '#15244a'],
    hotjupiter: ['#ffb066', '#c4522d', '#3a1610'],
    gasgiant: ['#edd0a4', '#b08256', '#3d2a1b'],
    temperate: ['#75c48e', '#2d6fa8', '#122640']
  };
  const pal = styleColors[phys.surfaceStyle] || styleColors.temperate;
  bodyGrad.addColorStop(0, pal[0]);
  bodyGrad.addColorStop(0.55, pal[1]);
  bodyGrad.addColorStop(1, pal[2]);
  ctx.fillStyle = bodyGrad;
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();

  if(phys.hasRings){
    ctx.strokeStyle = 'rgba(226, 206, 170, 0.65)';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.ellipse(cx, cy, r * 1.55, r * 0.34, -0.25, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Reticle corners
  ctx.strokeStyle = '#c4d36c';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(px + 14, py + 28); ctx.lineTo(px + 14, py + 14); ctx.lineTo(px + 28, py + 14);
  ctx.moveTo(px + pw - 14, py + ph - 28); ctx.lineTo(px + pw - 14, py + ph - 14); ctx.lineTo(px + pw - 28, py + ph - 14);
  ctx.stroke();

  // Right side details
  const rx = 424;
  ctx.fillStyle = '#8b818a';
  ctx.font = '600 12px "IBM Plex Mono", monospace';
  ctx.fillText(phys.thermalZone.toUpperCase(), rx, 122);

  ctx.fillStyle = '#29262d';
  ctx.font = '400 38px Georgia, serif';
  ctx.fillText(name.slice(0, 28), rx, 166);

  // Prediction badge box
  const predTxt = p.prediction
    ? (String(p.prediction).toLowerCase().includes('false') ? 'MIRIP CONTOH BUKAN PLANET'
      : (String(p.prediction).toLowerCase().includes('planet') ? 'MIRIP CONTOH PLANET' : 'PERLU DITINJAU'))
    : phys.planetType.toUpperCase();
  const probStr = (p.prob_planet_like !== undefined && p.prob_planet_like !== null && isFinite(Number(p.prob_planet_like)))
    ? (' · ' + fmtPct(p.prob_planet_like, 1)) : '';
  ctx.fillStyle = String(p.prediction || '').toLowerCase().includes('false') ? '#f0ddd4' : '#d9e3a2';
  ctx.fillRect(rx, 182, 360, 32);
  ctx.strokeStyle = 'rgba(48,42,51,0.28)';
  ctx.lineWidth = 1;
  ctx.strokeRect(rx, 182, 360, 32);
  ctx.fillStyle = '#29262d';
  ctx.font = '600 13px "IBM Plex Mono", monospace';
  ctx.fillText(predTxt + probStr, rx + 12, 203);

  // Telemetry grid (2x2)
  const cells = [
    ['JARI-JARI PLANET', fmtNum(phys.rade, 2) + ' R⊕'],
    ['SUHU KESETIMBANGAN', fmtNum(phys.eqt, 0) + ' K'],
    ['PERIODE ORBIT', fmtNum(phys.orbper, 2) + ' hari'],
    ['KEDALAMAN TRANSIT', fmtNum(phys.displayDepthPpm, 0) + ' ppm']
  ];
  cells.forEach(([lbl, val], i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const bx = rx + col * 204, by = 232 + row * 82;
    ctx.fillStyle = '#f0ece3';
    ctx.fillRect(bx, by, 192, 70);
    ctx.strokeStyle = 'rgba(48,42,51,0.2)';
    ctx.strokeRect(bx, by, 192, 70);
    ctx.fillStyle = '#867d87';
    ctx.font = '600 10px "IBM Plex Mono", monospace';
    ctx.fillText(lbl, bx + 12, by + 23);
    ctx.fillStyle = '#29262d';
    ctx.font = '600 22px "IBM Plex Mono", monospace';
    ctx.fillText(val, bx + 12, by + 54);
  });

  // Note line
  if(p.note){
    ctx.fillStyle = '#5a525e';
    ctx.font = 'italic 14px Georgia, serif';
    ctx.fillText('"' + String(p.note).slice(0, 74) + '"', rx, 424);
  }

  // Bottom strip: QR code + link
  ctx.strokeStyle = 'rgba(48,42,51,0.2)';
  ctx.beginPath(); ctx.moveTo(54, 466); ctx.lineTo(W - 54, 466); ctx.stroke();

  ctx.fillStyle = '#6d646e';
  ctx.font = '600 11px "IBM Plex Mono", monospace';
  ctx.fillText('TAUTAN INTERAKTIF 3D & PINDAI QR TIC:', 54, 496);
  ctx.fillStyle = '#29262d';
  ctx.font = '500 13px "IBM Plex Mono", monospace';
  ctx.fillText((_activeShareUrl || window.location.href).slice(0, 72), 54, 520);
  ctx.fillStyle = '#867d87';
  ctx.font = '400 11px "IBM Plex Sans", sans-serif';
  ctx.fillText('Dibuat dengan Eksoplanet Classifier & 3D Observatory Workbench · Sumber katalog: NASA Exoplanet Archive', 54, 554);

  // Embed QR code on bottom-right
  const qrBox = document.getElementById('share-qr-container');
  const qrCanvas = qrBox ? qrBox.querySelector('canvas') : null;
  const qrImg = qrBox ? qrBox.querySelector('img') : null;
  const qx = W - 186, qy = 446, qs = 128;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(qx - 6, qy - 6, qs + 12, qs + 12);
  ctx.strokeStyle = 'rgba(48,42,51,0.28)';
  ctx.strokeRect(qx - 6, qy - 6, qs + 12, qs + 12);
  if(qrCanvas){
    ctx.drawImage(qrCanvas, qx, qy, qs, qs);
  } else if(qrImg && qrImg.complete){
    ctx.drawImage(qrImg, qx, qy, qs, qs);
  }

  const safeName = String(name).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40);
  const a = document.createElement('a');
  a.href = c.toDataURL('image/png');
  a.download = 'kartu_eksoplanet_' + safeName + '.png';
  a.click();
  showToast('Kartu planet PNG diunduh');
}

function loadSharedPlanetToAnalysis(){
  closePlanetCloseupModal();
  fillFormValues(modalPlanetState);
  switchPage('analysis');
  if(typeof switchInputMethod==='function') switchInputMethod('manual');
  showToast('Parameter planet dibagikan sudah dimasukkan ke formulir.');
}

function checkInitialSharedPlanet(){
  const scriptEl = document.getElementById('initial-share-data');
  if(!scriptEl) return;
  let shared = null;
  try{
    shared = JSON.parse(scriptEl.textContent || 'null');
  }catch(_){ shared = null; }
  if(!shared) return;

  if(shared.not_found){
    showToast('Tautan planet yang dibagikan tidak ditemukan.');
    return;
  }

  setTimeout(() => {
    openPlanetCloseupModal({...shared, _isSharedView: true});
    showToast('Menampilkan planet yang dibagikan: ' + (shared.identifier || shared.name || 'Eksoplanet'));
  }, 620);
}



/* =========================================================
   INTERACTIVE BUTTON-BY-BUTTON TUTORIAL WITH CURVED ARROW
   ========================================================= */
const TUTORIAL_STORAGE_KEY = 'eksoplanet_workflow_tutorial_v4';
let _tourIndex = -1;
let _tourActive = false;
let _tutorialCompleted = false;
try{ _tutorialCompleted = localStorage.getItem(TUTORIAL_STORAGE_KEY) === '1'; }catch(_){ _tutorialCompleted = false; }

const TUTORIAL_STEPS = [
  {
    page: 'archive',
    selector: '#readiness-hero',
    title: '1. Periksa status dataset dan model',
    desc: 'Bagian ini membaca snapshot data yang tersedia dan memeriksa apakah pipeline Random Forest sudah dapat dipakai. Status siap berarti model tersimpan dan dapat menerima kandidat baru.',
    tip: 'Mulailah dari sini sebelum menjalankan klasifikasi. Selama panduan berlangsung, semua menu tetap dapat dibuka.'
  },
  {
    page: 'archive',
    selector: '#refresh-btn',
    title: '2. Ambil data dan latih model',
    desc: 'Pembaruan mengambil tabel TOI dan pscomppars dari NASA Exoplanet Archive. Saat menunggu, modal proses sekarang menjelaskan query yang berjalan, jumlah record yang diterima, snapshot, cleaning, fold training, metrik, clustering, dan penyimpanan model.',
    tip: 'Baca rincian proses dan hitungan record pada modal. Jika layanan NASA sedang bermasalah, snapshot dan model tersimpan sebelumnya tetap dapat digunakan.'
  },
  {
    page: 'archive',
    selector: '#dataset-record-preview-section',
    title: '3. Lihat data yang benar-benar diambil',
    desc: 'Tiga tampilan record memperlihatkan data mentah kandidat TOI, katalog planet terkonfirmasi, dan TOI setelah cleaning serta feature engineering. Dengan begitu, pengguna dapat melihat kolom dan record yang masuk ke sistem, bukan hanya membaca jumlah ringkasannya.',
    tip: 'Pilih Raw TOI, Planet terkonfirmasi, atau Setelah diproses. Tabel menampilkan hingga 20 record contoh dari snapshot aktif.'
  },
  {
    page: 'analysis',
    method: 'tic',
    selector: '#input-method-tabs',
    title: '4. Tentukan sumber input kandidat',
    desc: 'Pilih lookup TIC/QR untuk mengambil data katalog, input manual untuk mengirim parameter sendiri, atau CSV untuk memproses beberapa kandidat dalam satu permintaan.',
    tip: 'Setiap jalur input akhirnya menggunakan fungsi inferensi yang sama.'
  },
  {
    page: 'analysis',
    method: 'tic',
    selector: '#tic-action-group',
    title: '5. Ambil parameter dari katalog',
    desc: 'Masukkan satu atau beberapa TIC ID, lalu aplikasi mencari record TOI yang sesuai. Record yang ditemukan dapat diteruskan langsung ke analisis atau dipindahkan ke formulir.',
    tip: 'Nomor TIC yang valid belum tentu memiliki record kandidat TOI.'
  },
  {
    page: 'analysis',
    method: 'manual',
    selector: '#manual-form',
    title: '6. Kirim parameter dan jalankan inferensi',
    desc: 'Aplikasi membentuk 11 parameter dasar dan empat fitur turunan. Kolom yang kosong ditangani oleh median imputer dari data pelatihan; daftar nilai yang diimputasi disimpan pada laporan.',
    tip: 'Isi hanya data yang tersedia, tetapi perhatikan daftar parameter yang diimputasi pada hasil.'
  },
  {
    page: 'results',
    selector: '#result-section',
    title: '7. Tinjau hasil fisika dan machine learning',
    desc: 'Setelah satu kandidat berhasil dianalisis, tahap hasil akan terbuka. Baca klasifikasi, probabilitas, suara pohon, metrik validasi, confusion matrix, feature importance, perhitungan transit, dan analisis klaster.',
    tip: 'Tahap hasil tetap terkunci sampai analisis berhasil. Setelah membacanya, tandai hasil telah ditinjau untuk membuka tahap akhir.'
  },
  {
    page: 'studio',
    selector: '#studio-specimen-grid',
    title: '8. Buka visualisasi dari arsip analisis',
    desc: 'Visualisasi 3D hanya dapat memuat objek yang sudah dianalisis dan memiliki laporan tersimpan. Setelah tahap hasil ditinjau, pilih planet dari daftar riwayat pada halaman visualisasi.',
    tip: 'Tidak ada planet contoh atau objek buatan yang dapat dimasukkan langsung ke galeri simulasi.'
  }
];

function openTutorialGate(){
  const gate = document.getElementById('tutorial-gate');
  if(gate) gate.classList.add('show');
}

function skipTutorialGate(){
  const gate = document.getElementById('tutorial-gate');
  if(gate) gate.classList.remove('show');
  _tutorialCompleted = true;
  try{ localStorage.setItem(TUTORIAL_STORAGE_KEY, '1'); }catch(_){}
  updateWorkflowLocks();
}

function startInteractiveTutorial(startIdx){
  const gate = document.getElementById('tutorial-gate');
  if(gate) gate.classList.remove('show');

  _tourActive = true;
  _tourIndex = typeof startIdx === 'number' ? startIdx : 0;
  const layer = document.getElementById('tour-layer');
  if(layer) layer.classList.add('active');
  renderTutorialStep();
}

function endInteractiveTutorial(){
  _tourActive = false;
  _tourIndex = -1;
  _tutorialCompleted = true;
  const layer = document.getElementById('tour-layer');
  if(layer) layer.classList.remove('active');
  try{ localStorage.setItem(TUTORIAL_STORAGE_KEY, '1'); }catch(_){}
  updateWorkflowLocks();
  showToast('Panduan selesai. Alur bertahap sekarang aktif; kamu dapat membuka panduan kembali kapan saja.');
}

function prevTutorialStep(){
  if(!_tourActive) return;
  if(_tourIndex > 0){
    _tourIndex--;
    renderTutorialStep();
  }
}

function nextTutorialStep(){
  if(!_tourActive) return;
  if(_tourIndex < TUTORIAL_STEPS.length - 1){
    _tourIndex++;
    renderTutorialStep();
  } else {
    endInteractiveTutorial();
    switchPage('archive');
  }
}

function renderTutorialStep(){
  if(!_tourActive) return;
  const step = TUTORIAL_STEPS[_tourIndex];
  if(!step) return;

  if(step.page){
    if(workflowPermission(step.page)) switchPage(step.page);
    else if(workflowPermission('analysis')) switchPage('analysis');
    else switchPage('archive');
  }
  if(step.method) switchInputMethod(step.method);

  // Update text content
  const counter = document.getElementById('tour-step-counter');
  const titleEl = document.getElementById('tour-popover-title');
  const descEl = document.getElementById('tour-popover-desc');
  const tipEl = document.getElementById('tour-popover-tip');
  const dotsEl = document.getElementById('tour-dots');
  const prevBtn = document.getElementById('tour-prev-btn');
  const nextBtn = document.getElementById('tour-next-btn');

  if(counter) counter.textContent = 'Panduan · Langkah ' + (_tourIndex + 1) + ' dari ' + TUTORIAL_STEPS.length;
  if(titleEl) titleEl.textContent = step.title;
  if(descEl) descEl.textContent = step.desc;
  if(tipEl) tipEl.textContent = step.tip;
  if(prevBtn) prevBtn.disabled = (_tourIndex === 0);
  if(nextBtn) nextBtn.textContent = (_tourIndex === TUTORIAL_STEPS.length - 1) ? 'Selesai & Mulai Pakai ✓' : 'Lanjut →';

  if(dotsEl){
    dotsEl.innerHTML = TUTORIAL_STEPS.map((_, idx) => {
      const cls = idx < _tourIndex ? 'tour-dot done' : (idx === _tourIndex ? 'tour-dot active' : 'tour-dot');
      return '<span class="' + cls + '"></span>';
    }).join('');
  }

  // Wait briefly for page/tab transition & layout, then scroll & position spotlight + arrow
  setTimeout(() => {
    const target = document.querySelector(step.selector);
    if(target){
      const rect = target.getBoundingClientRect();
      const inView = rect.top >= 70 && rect.bottom <= window.innerHeight - 60;
      if(!inView){
        target.scrollIntoView({behavior:'smooth', block:'center'});
        setTimeout(() => positionTourVisuals(target), 320);
      } else {
        positionTourVisuals(target);
      }
    }
  }, 90);
}

function positionTourVisuals(target){
  if(!_tourActive || !target) return;
  const spot = document.getElementById('tour-spotlight');
  const pop = document.getElementById('tour-popover');
  const arrowPath = document.getElementById('tour-arrow-path');
  if(!spot || !pop || !arrowPath) return;

  const r = target.getBoundingClientRect();
  const pad = 7;
  const sLeft = Math.max(4, r.left - pad);
  const sTop = Math.max(4, r.top - pad);
  const sW = Math.min(window.innerWidth - sLeft - 4, r.width + pad * 2);
  const sH = Math.min(window.innerHeight - sTop - 4, r.height + pad * 2);

  spot.style.left = sLeft + 'px';
  spot.style.top = sTop + 'px';
  spot.style.width = Math.max(24, sW) + 'px';
  spot.style.height = Math.max(24, sH) + 'px';

  // Measure popover
  const popW = Math.min(380, window.innerWidth - 28);
  const popH = pop.offsetHeight || 255;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 36;

  // Choose best placement without overlapping spotlight
  let pLeft, pTop;
  let placement = 'bottom';

  if(sTop + sH + gap + popH < vh - 12){
    placement = 'bottom';
    pTop = sTop + sH + gap;
    pLeft = Math.max(14, Math.min(vw - popW - 14, sLeft + sW / 2 - popW / 2));
  } else if(sTop - gap - popH > 12){
    placement = 'top';
    pTop = sTop - gap - popH;
    pLeft = Math.max(14, Math.min(vw - popW - 14, sLeft + sW / 2 - popW / 2));
  } else if(sLeft - gap - popW > 12){
    placement = 'left';
    pLeft = sLeft - gap - popW;
    pTop = Math.max(14, Math.min(vh - popH - 14, sTop + sH / 2 - popH / 2));
  } else if(sLeft + sW + gap + popW < vw - 12){
    placement = 'right';
    pLeft = sLeft + sW + gap;
    pTop = Math.max(14, Math.min(vh - popH - 14, sTop + sH / 2 - popH / 2));
  } else {
    placement = 'bottom';
    pTop = Math.max(14, vh - popH - 16);
    pLeft = Math.max(14, Math.min(vw - popW - 14, vw / 2 - popW / 2));
  }

  pop.style.left = pLeft + 'px';
  pop.style.top = pTop + 'px';

  // Compute curved SVG arrow from popover edge to spotlight edge
  const targetCx = sLeft + sW / 2;
  const targetCy = sTop + sH / 2;
  let sx, sy, ex, ey, cx, cy;

  if(placement === 'bottom'){
    sx = Math.max(pLeft + 24, Math.min(pLeft + popW - 24, targetCx));
    sy = pTop - 2;
    ex = targetCx;
    ey = sTop + sH + 6;
    cx = (sx + ex) / 2 + (sx < ex ? -26 : 26);
    cy = (sy + ey) / 2;
  } else if(placement === 'top'){
    sx = Math.max(pLeft + 24, Math.min(pLeft + popW - 24, targetCx));
    sy = pTop + popH + 2;
    ex = targetCx;
    ey = sTop - 6;
    cx = (sx + ex) / 2 + (sx < ex ? -26 : 26);
    cy = (sy + ey) / 2;
  } else if(placement === 'left'){
    sx = pLeft + popW + 2;
    sy = pTop + popH / 2;
    ex = sLeft - 6;
    ey = targetCy;
    cx = (sx + ex) / 2;
    cy = (sy + ey) / 2 - 28;
  } else {
    sx = pLeft - 2;
    sy = pTop + popH / 2;
    ex = sLeft + sW + 6;
    ey = targetCy;
    cx = (sx + ex) / 2;
    cy = (sy + ey) / 2 - 28;
  }

  arrowPath.setAttribute('d', `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`);
}

window.addEventListener('resize', () => {
  if(_tourActive && TUTORIAL_STEPS[_tourIndex]){
    const target = document.querySelector(TUTORIAL_STEPS[_tourIndex].selector);
    if(target) positionTourVisuals(target);
  }
});
window.addEventListener('scroll', () => {
  if(_tourActive && TUTORIAL_STEPS[_tourIndex]){
    const target = document.querySelector(TUTORIAL_STEPS[_tourIndex].selector);
    if(target) positionTourVisuals(target);
  }
}, {passive: true});
window.addEventListener('keydown', (e) => {
  if(!_tourActive) return;
  if(e.key === 'Escape') endInteractiveTutorial();
  else if(e.key === 'ArrowRight') nextTutorialStep();
  else if(e.key === 'ArrowLeft') prevTutorialStep();
});

/* ---------- App Boot ---------- */
(function init(){
  const splashStart = Date.now();
  const minSplashMs = 520;
  setTimeout(dismissSplash, 2000);

  initPaperCardTilt();

  // Detect whether opened via direct /share/<id> link
  let hasInitialShare = false;
  try{
    const shEl = document.getElementById('initial-share-data');
    if(shEl){
      const parsed = JSON.parse(shEl.textContent || 'null');
      if(parsed && !parsed.not_found) hasInitialShare = true;
    }
  }catch(_){}

  checkInitialSharedPlanet();

  (async () => {
    try{ await loadStatus(); }catch(_){}
    try{ await loadHistory(); }catch(_){}
  })().finally(() => {
    updateWorkflowLocks();
    const wait = Math.max(0, minSplashMs - (Date.now() - splashStart));
    setTimeout(() => {
      dismissSplash();
      // Show welcome tutorial gate on first visit (unless opened via shared link)
      let seen = false;
      try{ seen = localStorage.getItem(TUTORIAL_STORAGE_KEY) === '1'; }catch(_){}
      _tutorialCompleted = Boolean(seen);
      updateWorkflowLocks();
      if(!seen && !hasInitialShare){
        setTimeout(openTutorialGate, 360);
      }
    }, wait);
  });
})();
