'use strict';

/* =========================================================
 * Конвертер PDF → PNG
 *
 * Вся отрисовка выполняется в браузере через pdf.js
 * (локальная копия в папке libs/). Сервер не используется:
 * страница работает и при открытии двойным щелчком (file://).
 *
 * Примечание: при открытии через file:// браузер запрещает
 * создавать Worker из локального файла, поэтому pdf.js
 * автоматически переключается на главный поток (fake worker)
 * и конвертация идёт без ошибок CORS.
 * ========================================================= */

// --- Настройка pdf.js ---
pdfjsLib.GlobalWorkerOptions.workerSrc = 'libs/pdf.worker.min.js';
const CMAP_URL = 'libs/cmaps/';                    // таблицы кодировок (важны для CJK-текста)
const STANDARD_FONTS_URL = 'libs/standard_fonts/'; // стандартные шрифты PDF

// --- Иконки (inline SVG, наследуют цвет текста) ---
const ICONS = {
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6z"/><polyline points="14 2 14 8 20 8"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
};

// --- Элементы страницы ---
const dropZone    = document.getElementById('dropZone');
const fileInput   = document.getElementById('fileInput');
const fileCard    = document.getElementById('fileCard');
const fileCountEl = document.getElementById('fileCount');
const fileListEl  = document.getElementById('fileList');
const convertBtn  = document.getElementById('convertBtn');
const btnLabel    = convertBtn.querySelector('.btn-label');
const progressEl  = document.getElementById('progress');
const progressBar = document.getElementById('progressBar');
const statusEl    = document.getElementById('status');
const resultsEl   = document.getElementById('results');

// --- Состояние ---
let selectedFiles = []; // PDF-файлы, выбранные через <input> или перетаскивание
let busy = false;       // идёт конвертация — приём файлов и повторный запуск блокируются

/* ==================== Вспомогательные функции ==================== */

// Человекочитаемый размер файла
function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1048576) return Math.round(bytes / 1024) + ' КБ';
  return (bytes / 1048576).toFixed(1).replace('.', ',') + ' МБ';
}

// Русские склонения: plural(2, 'страница', 'страницы', 'страниц')
function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Сохраняет blob как файл в папку загрузок браузера
function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // URL освобождаем с задержкой, чтобы браузер успел начать загрузку
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// Небольшое превью страницы для карточки результата
function makeThumbnail(sourceCanvas) {
  const height = 64;
  const width = Math.max(1, Math.round((sourceCanvas.width * height) / sourceCanvas.height));
  const thumb = document.createElement('canvas');
  thumb.width = width;
  thumb.height = height;
  const ctx = thumb.getContext('2d');
  ctx.fillStyle = '#ffffff'; // JPEG не поддерживает прозрачность — подложка белая
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(sourceCanvas, 0, 0, width, height);
  return thumb.toDataURL('image/jpeg', 0.75);
}

/* ==================== Список выбранных файлов ==================== */

// Добавляет PDF-файлы в список выбранных (пропускает дубликаты)
function addFiles(fileList) {
  if (busy) return;
  const incoming = Array.from(fileList).filter((f) => /\.pdf$/i.test(f.name));
  for (const file of incoming) {
    const isDuplicate = selectedFiles.some((s) => s.name === file.name && s.size === file.size);
    if (!isDuplicate) selectedFiles.push(file);
  }
  renderFileList();
}

function removeFile(index) {
  selectedFiles.splice(index, 1);
  renderFileList();
}

// Перерисовывает список файлов и синхронизирует состояние кнопки
function renderFileList() {
  fileListEl.innerHTML = '';

  selectedFiles.forEach((file, index) => {
    const row = document.createElement('li');
    row.className = 'file-row';

    const icon = document.createElement('span');
    icon.className = 'file-icon';
    icon.innerHTML = ICONS.doc;

    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = file.name;
    name.title = file.name;

    const size = document.createElement('span');
    size.className = 'file-size';
    size.textContent = formatSize(file.size);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'icon-btn';
    removeBtn.type = 'button';
    removeBtn.title = 'Убрать из списка';
    removeBtn.setAttribute('aria-label', 'Убрать файл ' + file.name);
    removeBtn.innerHTML = ICONS.close;
    removeBtn.addEventListener('click', () => removeFile(index));

    row.append(icon, name, size, removeBtn);
    fileListEl.appendChild(row);
  });

  fileCard.hidden = selectedFiles.length === 0;
  fileCountEl.textContent = selectedFiles.length
    ? ' · ' + selectedFiles.length + ' ' + plural(selectedFiles.length, 'файл', 'файла', 'файлов')
    : '';
  convertBtn.disabled = busy || selectedFiles.length === 0;
}

/* ==================== Выбор файлов ==================== */

function openFilePicker() {
  if (!busy) fileInput.click();
}

dropZone.addEventListener('click', openFilePicker);
dropZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openFilePicker();
  }
});

fileInput.addEventListener('change', () => {
  addFiles(fileInput.files);
  fileInput.value = ''; // чтобы один и тот же файл можно было выбрать повторно
});

// --- Перетаскивание файлов ---
for (const type of ['dragenter', 'dragover']) {
  dropZone.addEventListener(type, (e) => {
    e.preventDefault();
    dropZone.classList.add('hover');
  });
}
for (const type of ['dragleave', 'drop']) {
  dropZone.addEventListener(type, (e) => {
    e.preventDefault();
    dropZone.classList.remove('hover');
  });
}
dropZone.addEventListener('drop', (e) => {
  if (e.dataTransfer && e.dataTransfer.files.length > 0) {
    // FileList из DataTransfer допустимо присвоить input.files в Chrome
    fileInput.files = e.dataTransfer.files;
    addFiles(fileInput.files);
    fileInput.value = '';
  }
});

/* ==================== Карточка результата ==================== */

// Создаёт карточку результата для одного PDF-файла:
// шапка (имя, статус, «Скачать все») + строки готовых страниц
function createResultGroup(fileName) {
  const root = document.createElement('div');
  root.className = 'card result-group';

  const head = document.createElement('div');
  head.className = 'rg-head';

  const icon = document.createElement('span');
  icon.className = 'rg-icon pending';

  const title = document.createElement('span');
  title.className = 'rg-title';
  title.textContent = fileName;
  title.title = fileName;

  const meta = document.createElement('span');
  meta.className = 'rg-meta';

  const downloadAllBtn = document.createElement('button');
  downloadAllBtn.className = 'ghost-btn';
  downloadAllBtn.type = 'button';
  downloadAllBtn.textContent = 'Скачать все';
  downloadAllBtn.hidden = true;

  head.append(icon, title, meta, downloadAllBtn);

  const body = document.createElement('div');
  body.className = 'rg-body';

  root.append(head, body);

  const pages = []; // { fileName, blob } — для повторного сохранения

  async function downloadAll() {
    for (const page of pages) {
      downloadBlob(page.blob, page.fileName);
      await sleep(300); // небольшая задержка между загрузками
    }
  }
  downloadAllBtn.addEventListener('click', downloadAll);

  // Добавляет строку готовой страницы в карточку
  function addPage({ fileName, blob, thumbUrl, dimensions }) {
    pages.push({ fileName, blob });

    const row = document.createElement('div');
    row.className = 'page-row';

    const img = document.createElement('img');
    img.className = 'thumb';
    img.src = thumbUrl;
    img.alt = 'Превью: ' + fileName;

    const info = document.createElement('div');
    info.className = 'page-meta';

    const name = document.createElement('div');
    name.className = 'page-name';
    name.textContent = fileName;
    name.title = fileName;

    const sub = document.createElement('div');
    sub.className = 'page-sub';
    sub.textContent = dimensions + ' · ' + formatSize(blob.size);

    info.append(name, sub);

    const saveBtn = document.createElement('button');
    saveBtn.className = 'icon-btn';
    saveBtn.type = 'button';
    saveBtn.title = 'Сохранить PNG';
    saveBtn.setAttribute('aria-label', 'Сохранить ' + fileName);
    saveBtn.innerHTML = ICONS.download;
    saveBtn.addEventListener('click', () => downloadBlob(blob, fileName));

    row.append(img, info, saveBtn);
    body.appendChild(row);

    downloadAllBtn.hidden = false;
    const totalSize = pages.reduce((sum, p) => sum + p.blob.size, 0);
    meta.textContent = pages.length + ' ' + plural(pages.length, 'страница', 'страницы', 'страниц') +
      ' · ' + formatSize(totalSize);
  }

  function markDone() {
    icon.className = 'rg-icon done';
    icon.innerHTML = ICONS.check;
  }

  function markError(message) {
    icon.className = 'rg-icon error';
    icon.innerHTML = ICONS.alert;
    meta.textContent = '';
    downloadAllBtn.hidden = true;

    const error = document.createElement('div');
    error.className = 'rg-error';
    error.textContent = message;
    body.appendChild(error);
  }

  return { root, addPage, markDone, markError };
}

/* ==================== Состояние кнопки и прогресса ==================== */

function setStatus(text) {
  statusEl.textContent = text;
}

function setBusy(value) {
  busy = value;
  convertBtn.disabled = value || selectedFiles.length === 0;

  const spinner = convertBtn.querySelector('.spinner');
  if (value) {
    btnLabel.textContent = 'Конвертация…';
    if (!spinner) {
      const newSpinner = document.createElement('span');
      newSpinner.className = 'spinner';
      convertBtn.prepend(newSpinner);
    }
    progressEl.hidden = false;
    progressBar.style.width = '0%';
  } else {
    btnLabel.textContent = 'Конвертировать';
    if (spinner) spinner.remove();
    progressEl.hidden = true;
    progressBar.style.width = '0%';
    setStatus('');
  }
}

/* ==================== Конвертация ==================== */

convertBtn.addEventListener('click', async () => {
  if (busy || selectedFiles.length === 0) return;

  setBusy(true);
  resultsEl.innerHTML = '';

  const scale = parseFloat(document.querySelector('input[name="quality"]:checked').value);
  const totalFiles = selectedFiles.length;

  for (let i = 0; i < totalFiles; i++) {
    const file = selectedFiles[i];
    const group = createResultGroup(file.name);
    resultsEl.appendChild(group.root);
    progressBar.style.width = '0%';

    try {
      // Читаем файл через File API — это работает и на file://, без fetch
      const data = new Uint8Array(await file.arrayBuffer());
      setStatus('Файл ' + (i + 1) + ' из ' + totalFiles + ': разбор PDF…');

      const pdf = await pdfjsLib.getDocument({
        data,
        cMapUrl: CMAP_URL,
        standardFontDataUrl: STANDARD_FONTS_URL,
      }).promise;
      const baseName = file.name.replace(/\.pdf$/i, '');

      for (let n = 1; n <= pdf.numPages; n++) {
        setStatus('Файл ' + (i + 1) + ' из ' + totalFiles + ': страница ' + n + ' из ' + pdf.numPages + '…');
        progressBar.style.width = Math.round((n / pdf.numPages) * 100) + '%';

        const page = await pdf.getPage(n);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;

        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const fileName = baseName + '_page_' + n + '.png';
        downloadBlob(blob, fileName); // автосохранение в папку загрузок браузера

        group.addPage({
          fileName,
          blob,
          thumbUrl: makeThumbnail(canvas),
          dimensions: canvas.width + '×' + canvas.height,
        });

        // освобождаем память до следующей страницы
        canvas.width = 0;
        canvas.height = 0;
        page.cleanup();
      }

      group.markDone();
    } catch (err) {
      group.markError(err && err.message ? err.message : String(err));
    }
  }

  setBusy(false);
});

/* ==================== Инициализация ==================== */

renderFileList(); // синхронизация начального состояния (кнопка отключена, список пуст)