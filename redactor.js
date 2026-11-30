/**
 * redactor.js — 瀏覽器本機端檢驗報告物理去識別化模組
 * 運作原理：PDF / 圖片 → Canvas 渲染 → 自動掃描敏感文字座標 ＋ 手動補塗 → 平面化匯出純 JPEG Base64
 */
class LabRedactorEngine {
  constructor() {
    // 敏感個資關鍵字（符合時遮蔽該區塊及其右側鄰近數值）
    this.PII_KEYWORDS = [
      '姓名', '病患姓名', '病人姓名', '受檢者',
      '病歷號', '病歷號碼', '病歷編號', '身分證', '身份證',
      '電話', '聯絡電話', '手機', '生日', '出生日期', '住址', '地址'
    ];

    // 臨床必要安全詞（絕對保留不自動遮蔽）
    this.SAFE_KEYWORDS = [
      '性別', '年齡', '採檢日期', '開單日期', '報告日期', '檢驗日期', '檢驗項目', '參考值', '單位'
    ];

    // 台灣身分證字號與手機號碼正規表達式
    this.PII_PATTERNS = [
      /[A-Z][1289]\d{8}/i,
      /09\d{2}[-\s]?\d{3}[-\s]?\d{3}/
    ];

    this.RENDER_SCALE = 2.0;   // PDF 渲染倍率（2.0 可確保五欄小數點清晰）
    this.JPEG_QUALITY = 0.85;  // 匯出 JPEG 壓縮品質
    this.MAX_PDF_PAGES = 10;   // 單份 PDF 最多載入頁數上限

    this.pages = [];           // 儲存每一頁的底圖畫布、遮罩清單與勾選狀態
    this.currentIndex = 0;
    this.isDrawing = false;
    this.startPoint = null;
    this.currentRect = null;
    this.resolvePromise = null;
    this.eventsBound = false;
  }

  /**
   * 綁定 Modal 與 Canvas 互動事件（僅初始化一次）
   */
  init() {
    if (this.eventsBound) return;

    this.modal = document.getElementById('redactorModal');
    this.canvas = document.getElementById('redactorCanvas');
    this.ctx = this.canvas.getContext('2d');
    this.statusEl = document.getElementById('redactorStatus');
    this.pageNavEl = document.getElementById('redactorPageNav');
    this.pageLabelEl = document.getElementById('redactorPageLabel');
    this.includeCheckEl = document.getElementById('redactorIncludeCheck');

    // 工具列按鈕
    document.getElementById('redactorPrevBtn').addEventListener('click', () => this.switchPage(-1));
    document.getElementById('redactorNextBtn').addEventListener('click', () => this.switchPage(1));
    document.getElementById('redactorUndoBtn').addEventListener('click', () => this.undoBox());
    document.getElementById('redactorClearBtn').addEventListener('click', () => this.clearPageBoxes());
    document.getElementById('redactorAutoBtn').addEventListener('click', () => this.restoreAutoBoxes());
    document.getElementById('redactorCancelBtn').addEventListener('click', () => this.close(null));
    document.getElementById('redactorCloseBtn').addEventListener('click', () => this.close(null));
    document.getElementById('redactorConfirmBtn').addEventListener('click', () => this.confirmAndExport());

    this.includeCheckEl.addEventListener('change', (e) => {
      if (this.pages[this.currentIndex]) {
        this.pages[this.currentIndex].included = e.target.checked;
        this.updateConfirmButtonText();
      }
    });

    // 滑鼠拖曳事件
    this.canvas.addEventListener('mousedown', (e) => this.onPointerDown(e.clientX, e.clientY));
    window.addEventListener('mousemove', (e) => {
      if (this.isDrawing) this.onPointerMove(e.clientX, e.clientY);
    });
    window.addEventListener('mouseup', () => {
      if (this.isDrawing) this.onPointerUp();
    });

    // 觸控拖曳事件（相容平板與手機）
    this.canvas.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) {
        e.preventDefault();
        this.onPointerDown(e.touches[0].clientX, e.touches[0].clientY);
      }
    }, { passive: false });

    this.canvas.addEventListener('touchmove', (e) => {
      if (this.isDrawing && e.touches.length === 1) {
        e.preventDefault();
        this.onPointerMove(e.touches[0].clientX, e.touches[0].clientY);
      }
    }, { passive: false });

    this.canvas.addEventListener('touchend', () => {
      if (this.isDrawing) this.onPointerUp();
    });

    this.eventsBound = true;
  }

  /**
   * 開啟去識別化視窗（回傳 Promise，取消回傳 null，確認回傳去識別化圖片陣列）
   * @param {File} file 使用者選取的 PDF 或圖片檔
   */
  async open(file) {
    this.init();
    this.pages = [];
    this.currentIndex = 0;

    this.modal.classList.add('is-open');
    this.setStatus('正在本機解析檔案，資料不會上傳至任何伺服器...', 'info');

    try {
      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        await this.loadPdfFile(file);
      } else if (file.type.startsWith('image/')) {
        await this.loadImageFile(file);
      } else {
        throw new Error('不支援的檔案格式，請上傳 PDF、JPG 或 PNG。');
      }

      this.renderCurrentPage();
      return new Promise((resolve) => {
        this.resolvePromise = resolve;
      });
    } catch (err) {
      alert('檔案讀取失敗：' + err.message);
      this.close(null);
      return null;
    }
  }

  /**
   * 本機載入並解析 PDF（含自動掃描文字座標）
   */
  async loadPdfFile(file) {
    if (typeof pdfjsLib === 'undefined') {
      throw new Error('尚未載入 PDF.js 函式庫，請檢查 index.html 的 script 引入。');
    }

    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const totalPages = Math.min(pdf.numPages, this.MAX_PDF_PAGES);

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      this.setStatus(`正在本機渲染與偵測個資（第 ${pageNum} / ${totalPages} 頁）...`, 'info');
      const page = await pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: this.RENDER_SCALE });

      // 建立該頁的離屏底圖畫布
      const baseCanvas = document.createElement('canvas');
      baseCanvas.width = Math.floor(viewport.width);
      baseCanvas.height = Math.floor(viewport.height);
      const baseCtx = baseCanvas.getContext('2d');

      await page.render({ canvasContext: baseCtx, viewport }).promise;

      // 掃描 PDF 文字層並自動定位個資黑框
      const { boxes, hasTextLayer } = await this.detectPiiBoxes(page, viewport);

      this.pages.push({
        pageNum,
        baseCanvas,
        autoBoxes: boxes.map(b => ({ ...b })),
        boxes: boxes.map(b => ({ ...b })),
        hasTextLayer,
        included: true
      });
    }
  }

  /**
   * 本機載入圖片檔（JPG / PNG）
   */
  loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          // 過大照片等比縮小至寬度 1800px 內以節省傳輸體積
          const maxWidth = 1800;
          const ratio = img.width > maxWidth ? maxWidth / img.width : 1;
          const baseCanvas = document.createElement('canvas');
          baseCanvas.width = Math.floor(img.width * ratio);
          baseCanvas.height = Math.floor(img.height * ratio);
          baseCanvas.getContext('2d').drawImage(img, 0, 0, baseCanvas.width, baseCanvas.height);

          this.pages.push({
            pageNum: 1,
            baseCanvas,
            autoBoxes: [],
            boxes: [],
            hasTextLayer: false,
            included: true
          });
          resolve();
        };
        img.onerror = () => reject(new Error('無法讀取圖片內容'));
        img.src = e.target.result;
      };
      reader.onerror = () => reject(new Error('讀取檔案失敗'));
      reader.readAsDataURL(file);
    });
  }

  /**
   * 掃描 PDF 文字層並自動計算敏感個資遮蔽框（支援「姓 名」含空白或拆字排版）
   */
  async detectPiiBoxes(page, viewport) {
    const textContent = await page.getTextContent();
    const rawItems = textContent.items || [];
    if (rawItems.length === 0) {
      return { boxes: [], hasTextLayer: false };
    }

    // 轉換所有文字區塊為 Canvas 像素座標
    const items = rawItems
      .filter(it => it.str && it.str.trim() !== '')
      .map((it) => {
        const tx = pdfjsLib.Util.transform(viewport.transform, it.transform);
        const fontHeight = Math.hypot(tx[2], tx[3]) || (it.height * viewport.scale) || 18;
        const width = Math.max((it.width || 0) * viewport.scale, fontHeight);
        return {
          str: it.str.trim(),
          cleanStr: it.str.replace(/[\s\u3000]+/g, ''), // 移除半形與全形空白供比對
          x: tx[4],
          y: tx[5] - fontHeight * 0.88,
          w: width,
          h: fontHeight * 1.32,
          fontHeight
        };
      });

    const detectedBoxes = [];
    const maskedIndices = new Set();

    const isSafeText = (cleanStr) => this.SAFE_KEYWORDS.some(kw => cleanStr.includes(kw));
    const isPiiKeyword = (cleanStr) => this.PII_KEYWORDS.some(kw => cleanStr.includes(kw));
    const isPiiPattern = (cleanStr) => this.PII_PATTERNS.some(reg => reg.test(cleanStr));

    // 輔助函式：尋找同一列右側緊鄰的文字區塊並加入遮罩
    const maskRightAdjacent = (anchorItem, anchorIdx) => {
      let foundAdjacent = false;
      for (let j = 0; j < items.length; j++) {
        if (j === anchorIdx) continue;
        const candidate = items[j];
        const sameRow = Math.abs(candidate.y - anchorItem.y) <= anchorItem.fontHeight * 0.85;
        const dx = candidate.x - (anchorItem.x + anchorItem.w);
        if (sameRow && dx >= -10 && dx <= 160 * (this.RENDER_SCALE / 2)) {
          if (!isSafeText(candidate.cleanStr) && !isPiiKeyword(candidate.cleanStr)) {
            maskedIndices.add(j);
            foundAdjacent = true;
            break;
          }
        }
      }
      if (!foundAdjacent) {
        detectedBoxes.push({
          x: anchorItem.x + anchorItem.w + 2,
          y: anchorItem.y - 2,
          w: 140,
          h: anchorItem.h + 4,
          auto: true
        });
      }
    };

    items.forEach((item, idx) => {
      if (isSafeText(item.cleanStr) && !isPiiKeyword(item.cleanStr)) return;

      // 情況 A：直接符合身分證字號或手機格式
      if (isPiiPattern(item.cleanStr)) {
        maskedIndices.add(idx);
        return;
      }

      // 情況 B：處理 PDF 將「姓」與「名」拆成兩個獨立文字區塊的排版
      if (item.cleanStr === '姓') {
        const nextItem = items[idx + 1];
        if (
          nextItem &&
          Math.abs(nextItem.y - item.y) <= item.fontHeight * 0.85 &&
          nextItem.cleanStr.startsWith('名')
        ) {
          const colonMatch = nextItem.str.match(/[:：]\s*(.+)$/);
          if (colonMatch && colonMatch[1].trim().length > 0) {
            const labelPart = nextItem.str.split(/[:：]/)[0] + '：';
            const ratio = Math.min(labelPart.length / nextItem.str.length, 0.55);
            detectedBoxes.push({
              x: nextItem.x + nextItem.w * ratio - 4,
              y: nextItem.y - 2,
              w: nextItem.w * (1 - ratio) + 12,
              h: nextItem.h + 4,
              auto: true
            });
          } else {
            maskRightAdjacent(nextItem, idx + 1);
          }
          return;
        }
      }

      // 情況 C：符合敏感標籤（已忽略中間空白，例如「姓 名：OOO」或「病歷號：」）
      if (isPiiKeyword(item.cleanStr)) {
        const colonMatch = item.str.match(/[:：]\s*(.+)$/);
        if (colonMatch && colonMatch[1].trim().length > 0) {
          const labelPart = item.str.split(/[:：]/)[0] + '：';
          const ratio = Math.min(labelPart.length / item.str.length, 0.55);
          detectedBoxes.push({
            x: item.x + item.w * ratio - 4,
            y: item.y - 2,
            w: item.w * (1 - ratio) + 12,
            h: item.h + 4,
            auto: true
          });
        } else {
          maskRightAdjacent(item, idx);
        }
      }
    });

    maskedIndices.forEach((idx) => {
      const it = items[idx];
      detectedBoxes.push({
        x: it.x - 4,
        y: it.y - 2,
        w: it.w + 10,
        h: it.h + 4,
        auto: true
      });
    });

    return { boxes: detectedBoxes, hasTextLayer: true };
  }

  /**
   * 顯示目前頁數並重繪畫布
   */
  renderCurrentPage() {
    const pageData = this.pages[this.currentIndex];
    if (!pageData) return;

    this.canvas.width = pageData.baseCanvas.width;
    this.canvas.height = pageData.baseCanvas.height;

    // 多頁導覽控制
    if (this.pages.length > 1) {
      this.pageNavEl.style.display = 'flex';
      this.pageLabelEl.textContent = `第 ${this.currentIndex + 1} / ${this.pages.length} 頁`;
      document.getElementById('redactorPrevBtn').disabled = this.currentIndex === 0;
      document.getElementById('redactorNextBtn').disabled = this.currentIndex === this.pages.length - 1;
      this.includeCheckEl.checked = pageData.included;
    } else {
      this.pageNavEl.style.display = 'none';
    }

    // 狀態提示文字
    if (!pageData.hasTextLayer) {
      this.setStatus('此檔案為掃描圖檔或照片（無文字層），請直接以滑鼠拖曳遮蔽姓名、病歷號與身分證。', 'warn');
    } else if (pageData.autoBoxes.length > 0) {
      this.setStatus(`已在本機自動偵測並遮蔽 ${pageData.autoBoxes.length} 處敏感個資。請目視確認，必要時可用滑鼠拖曳補塗。`, 'success');
    } else {
      this.setStatus('未自動偵測到常見個資標籤，請目視檢查報告並以滑鼠拖曳遮蔽姓名與病歷號。', 'warn');
    }

    this.updateConfirmButtonText();
    this.redraw();
  }

  /**
   * 重繪底圖、既有黑框與正在拖曳的預覽框
   */
  redraw() {
    const pageData = this.pages[this.currentIndex];
    if (!pageData) return;

    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(pageData.baseCanvas, 0, 0);

    // 繪製所有已確認之實心黑框
    this.ctx.fillStyle = '#000000';
    pageData.boxes.forEach((b) => {
      this.ctx.fillRect(b.x, b.y, b.w, b.h);
    });

    // 繪製滑鼠拖曳中的預覽框
    if (this.currentRect) {
      this.ctx.save();
      this.ctx.fillStyle = 'rgba(239, 68, 68, 0.35)';
      this.ctx.strokeStyle = '#ef4444';
      this.ctx.lineWidth = 3;
      this.ctx.setLineDash([8, 5]);
      this.ctx.fillRect(this.currentRect.x, this.currentRect.y, this.currentRect.w, this.currentRect.h);
      this.ctx.strokeRect(this.currentRect.x, this.currentRect.y, this.currentRect.w, this.currentRect.h);
      this.ctx.restore();
    }
  }

  /**
   * HiDPI 與 CSS 縮放座標校正
   */
  getCanvasPoint(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / rect.width;
    const scaleY = this.canvas.height / rect.height;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY
    };
  }

  onPointerDown(clientX, clientY) {
    this.isDrawing = true;
    this.startPoint = this.getCanvasPoint(clientX, clientY);
    this.currentRect = { x: this.startPoint.x, y: this.startPoint.y, w: 0, h: 0 };
  }

  onPointerMove(clientX, clientY) {
    const pt = this.getCanvasPoint(clientX, clientY);
    this.currentRect = {
      x: Math.min(this.startPoint.x, pt.x),
      y: Math.min(this.startPoint.y, pt.y),
      w: Math.abs(pt.x - this.startPoint.x),
      h: Math.abs(pt.y - this.startPoint.y)
    };
    this.redraw();
  }

  onPointerUp() {
    this.isDrawing = false;
    if (this.currentRect && this.currentRect.w >= 8 && this.currentRect.h >= 8) {
      this.pages[this.currentIndex].boxes.push({ ...this.currentRect, auto: false });
    }
    this.currentRect = null;
    this.redraw();
  }

  switchPage(delta) {
    const next = this.currentIndex + delta;
    if (next >= 0 && next < this.pages.length) {
      this.currentIndex = next;
      this.renderCurrentPage();
    }
  }

  undoBox() {
    const pageData = this.pages[this.currentIndex];
    if (pageData && pageData.boxes.length > 0) {
      pageData.boxes.pop();
      this.redraw();
    }
  }

  clearPageBoxes() {
    const pageData = this.pages[this.currentIndex];
    if (pageData) {
      pageData.boxes = [];
      this.redraw();
    }
  }

  restoreAutoBoxes() {
    const pageData = this.pages[this.currentIndex];
    if (pageData) {
      pageData.boxes = pageData.autoBoxes.map(b => ({ ...b }));
      this.redraw();
    }
  }

  updateConfirmButtonText() {
    const includedCount = this.pages.filter(p => p.included).length;
    const btn = document.getElementById('redactorConfirmBtn');
    btn.disabled = includedCount === 0;
    btn.textContent = this.pages.length > 1
      ? `確認去識別化並匯入（${includedCount} 頁）`
      : '確認去識別化並匯入';
  }

  setStatus(msg, type = 'info') {
    this.statusEl.textContent = msg;
    this.statusEl.className = `redactor-status redactor-status--${type}`;
  }

  /**
   * 平面化匯出所有已勾選頁面為純 JPEG Base64（完全剝離 PDF 文字層與原始檔名）
   */
  confirmAndExport() {
    const exported = [];
    const exportCanvas = document.createElement('canvas');
    const exportCtx = exportCanvas.getContext('2d');

    this.pages.forEach((p) => {
      if (!p.included) return;

      exportCanvas.width = p.baseCanvas.width;
      exportCanvas.height = p.baseCanvas.height;
      exportCtx.drawImage(p.baseCanvas, 0, 0);

      exportCtx.fillStyle = '#000000';
      p.boxes.forEach((b) => {
        exportCtx.fillRect(b.x, b.y, b.w, b.h);
      });

      const dataUrl = exportCanvas.toDataURL('image/jpeg', this.JPEG_QUALITY);
      const pureBase64 = dataUrl.split(',')[1];

      exported.push({
        base64: pureBase64,
        mimeType: 'image/jpeg',
        previewDataUrl: dataUrl,
        displayName: `已去識別化報告_P${p.pageNum}.jpg`
      });
    });

    this.close(exported);
  }

  close(result) {
    this.modal.classList.remove('is-open');
    this.pages = [];
    if (this.resolvePromise) {
      const resolve = this.resolvePromise;
      this.resolvePromise = null;
      resolve(result);
    }
  }
}

// 掛載全域實例供 index.html 直接呼叫
window.LabRedactor = new LabRedactorEngine();