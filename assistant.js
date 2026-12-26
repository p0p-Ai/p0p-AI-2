/* p0p Assistant — AI & Smart Offline Assistant
 *  1. ترجمة النصوص والصور (Arabic ↔ English ↔ French ↔ Spanish)
 *  2. كتابة الإيميلات والخطابات الاحترافية (قوالب فورية أوفلاين + Gemini AI اختياري)
 *  3. تلخيص النصوص والصور (ذكي أوفلاين + Gemini AI اختياري)
 *  Export: نسخ / Word (.doc) / PDF
 */
(function () {
  window.P0P = window.P0P || {};
  const UI = () => window.P0P.UI;
  const DB = () => window.P0P.DB;
  const EXP = () => window.P0P.Exporters;

  const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

  const LANGS = {
    ar: { label: 'العربية', dir: 'rtl', tess: 'ara', native: 'العربية' },
    en: { label: 'الإنجليزية (English)', dir: 'ltr', tess: 'eng', native: 'English' },
    fr: { label: 'الفرنسية (Français)', dir: 'ltr', tess: 'fra', native: 'Français' },
    es: { label: 'الإسبانية (Español)', dir: 'ltr', tess: 'spa', native: 'Español' }
  };

  const STOPWORDS = new Set([
    // Arabic
    'في', 'من', 'على', 'إلى', 'الى', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'تلك', 'التي', 'الذي',
    'الذين', 'كان', 'كانت', 'يكون', 'تكون', 'تم', 'تمت', 'أن', 'ان', 'إن', 'أو', 'او', 'ثم',
    'لا', 'لم', 'لن', 'ما', 'هل', 'قد', 'كل', 'بعض', 'غير', 'بين', 'بعد', 'قبل', 'حتى',
    'عند', 'منذ', 'خلال', 'حول', 'دون', 'نحو', 'هو', 'هي', 'هم', 'نحن', 'أنا', 'كما', 'لكن', 'أي', 'فقط',
    // English
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had',
    'not', 'but', 'all', 'can', 'will', 'your', 'our', 'their', 'into', 'about', 'more', 'been',
    // French
    'les', 'des', 'une', 'pour', 'que', 'qui', 'dans', 'par', 'sur', 'pas', 'plus', 'avec', 'est', 'sont', 'nous', 'vous',
    // Spanish
    'los', 'las', 'una', 'para', 'por', 'con', 'que', 'del', 'como', 'mas', 'más', 'pero', 'sobre', 'entre', 'esta', 'este'
  ]);

  let activeTab = 'translate';
  let busy = false;
  let lastTransImage = null; // { dataUrl, mime }
  let lastSumImage = null;   // { dataUrl, mime }

  function $(id) { return document.getElementById(id); }

  function isRtlText(text, langHint = '') {
    if (langHint === 'ar') return true;
    if (langHint === 'en' || langHint === 'fr' || langHint === 'es') return false;
    return /[\u0600-\u06FF]/.test(String(text || ''));
  }

  function setStatus(elId, msg, type = 'info') {
    const el = $(elId);
    if (!el) return;
    if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.classList.remove('hidden');
    el.className = `as-status ${type}`;
    el.textContent = msg;
  }

  function setBusy(flag) {
    busy = flag;
    document.querySelectorAll('#view-assistant button[data-as-action]').forEach((b) => { b.disabled = flag; });
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('تعذّر قراءة الصورة'));
      fr.readAsDataURL(file);
    });
  }

  function getGeminiConfig() {
    const s = DB().getSettings();
    return {
      key: String(s.geminiKey || '').trim(),
      model: s.geminiModel || 'gemini-2.5-flash'
    };
  }

  async function callGemini({ prompt, imageDataUrl = null, imageMime = 'image/png', temperature = 0.35 }) {
    const { key, model } = getGeminiConfig();
    if (!key) throw new Error('NO_GEMINI_KEY');
    const parts = [{ text: prompt }];
    if (imageDataUrl && imageDataUrl.includes(',')) {
      parts.push({
        inline_data: {
          mime_type: imageMime || 'image/png',
          data: imageDataUrl.split(',')[1]
        }
      });
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature, maxOutputTokens: 2048 }
        })
      });
      clearTimeout(timer);
      if (!res.ok) {
        let msg = '';
        try { msg = (await res.json())?.error?.message || ''; } catch {}
        throw new Error(msg || `خطأ من Gemini (${res.status})`);
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim();
      if (!text) throw new Error('لم يُرجع المساعد نصاً.');
      return text;
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') throw new Error('انتهت مهلة الاتصال بـ Gemini.');
      throw err;
    }
  }

  /* ---------------- Lazy Tesseract.js OCR (Offline / No-Key Fallback) ---------------- */
  let tessLoadPromise = null;
  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (tessLoadPromise) return tessLoadPromise;
    tessLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TESSERACT_CDN;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => {
        tessLoadPromise = null;
        reject(new Error('تعذّر تحميل محرك قراءة الصور (Tesseract.js). تأكد من الاتصال بالإنترنت أو أضف مفتاح Gemini AI من الإعدادات.'));
      };
      document.head.appendChild(s);
    });
    return tessLoadPromise;
  }

  async function extractTextFromImage(dataUrl, mime, langHint, statusId) {
    // 1. Prefer Gemini Vision if key configured (far better Arabic OCR)
    if (getGeminiConfig().key) {
      setStatus(statusId, 'جاري قراءة النص من الصورة عبر Gemini AI...', 'info');
      const text = await callGemini({
        prompt: 'استخرج النص المكتوب داخل هذه الصورة بدقة تامة كما هو وبنفس لغته وترتيبه بدون أي مقدمات أو تعليقات إضافية.',
        imageDataUrl: dataUrl,
        imageMime: mime,
        temperature: 0.1
      });
      return text.trim();
    }

    // 2. Free client-side OCR via Tesseract.js
    setStatus(statusId, 'جاري تحميل محرك قراءة الصور (أول مرة فقط)...', 'info');
    const Tesseract = await loadTesseract();
    const tessLang = langHint === 'auto' ? 'ara+eng' : (LANGS[langHint]?.tess || 'ara+eng');
    setStatus(statusId, `جاري استخراج النص من الصورة (${tessLang})...`, 'info');
    const result = await Tesseract.recognize(dataUrl, tessLang, {
      logger: (m) => {
        if (m && m.status === 'recognizing text' && typeof m.progress === 'number') {
          setStatus(statusId, `جاري قراءة الصورة... ${Math.round(m.progress * 100)}%`, 'info');
        }
      }
    });
    const out = (result?.data?.text || '').trim();
    if (!out) throw new Error('لم يتم العثور على نص واضح داخل الصورة.');
    return out;
  }

  /* ---------------- Free Translation Engine (with automatic chunking) ---------------- */
  function chunkText(text, maxLen = 420) {
    const clean = String(text || '').trim();
    if (clean.length <= maxLen) return [clean];
    const parts = clean.split(/(\n+|(?<=[.!؟?؛。])\s+)/);
    const chunks = [];
    let cur = '';
    for (const p of parts) {
      if ((cur + p).length > maxLen && cur.trim()) {
        chunks.push(cur);
        cur = p;
      } else {
        cur += p;
      }
    }
    if (cur.trim()) chunks.push(cur);
    return chunks;
  }

  async function translateViaGoogleGtx(text, src, tgt) {
    const sl = src === 'auto' ? 'auto' : src;
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tgt)}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('gtx_failed');
    const data = await res.json();
    if (!Array.isArray(data?.[0])) throw new Error('gtx_bad_json');
    return data[0].map((seg) => seg?.[0] || '').join('');
  }

  async function translateViaMyMemory(text, src, tgt) {
    const sl = src === 'auto' ? (isRtlText(text) ? 'ar' : 'en') : src;
    if (sl === tgt) return text;
    const chunks = chunkText(text, 440);
    const out = [];
    for (const ch of chunks) {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(ch)}&langpair=${encodeURIComponent(sl + '|' + tgt)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error('mymemory_failed');
      const data = await res.json();
      const t = data?.responseData?.translatedText;
      if (!t || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(t)) throw new Error('mymemory_limit');
      out.push(t);
    }
    return out.join(' ');
  }

  async function translateText(text, src, tgt) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('اكتب أو الصق النص المراد ترجمته أولاً.');
    if (src !== 'auto' && src === tgt) return clean;

    // 1. Gemini AI (best quality, respects tone & idioms)
    if (getGeminiConfig().key) {
      const targetName = LANGS[tgt]?.label || tgt;
      const srcDesc = src === 'auto' ? 'اللغة الأصلية للنص' : (LANGS[src]?.label || src);
      return callGemini({
        prompt: `ترجم النص التالي من (${srcDesc}) إلى (${targetName}) بدقة واحترافية عالية مع الحفاظ على التنسيق والمعنى. أرجع الترجمة فقط بدون أي مقدمات:\n\n${clean}`,
        temperature: 0.2
      });
    }

    // 2. Free public translation fallback (Google gtx → MyMemory)
    try {
      const chunks = chunkText(clean, 2800);
      const out = [];
      for (const ch of chunks) {
        out.push(await translateViaGoogleGtx(ch, src, tgt));
      }
      return out.join('\n').trim();
    } catch {
      try {
        return (await translateViaMyMemory(clean, src, tgt)).trim();
      } catch {
        throw new Error('تعذّرت الترجمة الآن (تأكد من الاتصال بالإنترنت، أو أضف مفتاح Gemini AI من الإعدادات).');
      }
    }
  }

  /* ---------------- Offline Smart Extractive Summarizer ---------------- */
  function offlineSummarize(text, lengthMode = 'medium') {
    const clean = String(text || '').replace(/\r/g, '').trim();
    if (!clean) return { summary: '', origWords: 0, sumWords: 0, points: [] };

    const origWords = clean.split(/\s+/).filter(Boolean).length;
    // Split sentences across Arabic, English, French, Spanish punctuation & newlines
    const rawSents = clean
      .split(/(?<=[.!?؟!؛])\s+|\n{1,}/)
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s.length >= 14);

    if (rawSents.length <= 2) {
      return { summary: clean, origWords, sumWords: origWords, points: rawSents };
    }

    const ratio = lengthMode === 'short' ? 0.25 : lengthMode === 'detailed' ? 0.55 : 0.38;
    const minCount = lengthMode === 'short' ? 2 : lengthMode === 'detailed' ? 5 : 3;
    const maxCount = lengthMode === 'short' ? 4 : lengthMode === 'detailed' ? 12 : 7;
    const pickCount = Math.max(minCount, Math.min(maxCount, Math.min(rawSents.length, Math.round(rawSents.length * ratio))));

    // Build word frequency map
    const freq = new Map();
    const tokenize = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
    rawSents.forEach((s) => {
      tokenize(s).forEach((w) => freq.set(w, (freq.get(w) || 0) + 1));
    });

    const scored = rawSents.map((sent, idx) => {
      const toks = tokenize(sent);
      let score = 0;
      toks.forEach((w) => { score += (freq.get(w) || 0); });
      score = toks.length ? score / Math.sqrt(toks.length) : 0;
      if (idx === 0) score *= 1.3;
      if (/\d/.test(sent)) score *= 1.18;
      if (/%|٪|مليون|ألف|جنيه|ريال|دولار|النتيجة|الخلاصة|المهم|يجب|توصي|conclusion|summary|total|important|résultat|resumen/i.test(sent)) score *= 1.35;
      return { sent, idx, score };
    });

    const top = scored.sort((a, b) => b.score - a.score).slice(0, pickCount).sort((a, b) => a.idx - b.idx);
    const points = top.map((x) => x.sent);
    const summary = lengthMode === 'short'
      ? points.map((p) => `• ${p}`).join('\n')
      : points.join('\n\n');
    const sumWords = summary.split(/\s+/).filter(Boolean).length;
    return { summary, origWords, sumWords, points };
  }

  /* ---------------- Offline Email & Formal Letter Templates (AR/EN/FR/ES) ---------------- */
  function buildOfflineDocument({ kind, lang, purpose, tone, to, company, from, subject, date, points }) {
    const recipient = (to || '').trim();
    const org = (company || '').trim();
    const sender = (from || '').trim();
    const subj = (subject || '').trim();
    const dt = (date || '').trim() || UI().todayDMY();
    const notes = (points || '').trim();
    const bullets = notes ? notes.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
    const notesBlock = bullets.length > 1
      ? bullets.map((l) => (l.startsWith('•') || l.startsWith('-') ? l : `• ${l}`)).join('\n')
      : notes;

    const T = {
      ar: {
        greet: recipient ? `الأستاذ/ة ${recipient} المحترم/ة،` : 'السادة المحترمين،',
        greetFriendly: recipient ? `أهلاً ${recipient}،` : 'مرحباً،',
        open: kind === 'letter' ? 'تحية طيبة وبعد،،،' : 'تحية طيبة،',
        closeFormal: 'وتفضلوا بقبول فائق الاحترام والتقدير،',
        closeFriendly: 'مع خالص التحية،',
        closeDirect: 'شكراً لتعاونكم،',
        purposes: {
          rfq: 'نرجو من سيادتكم التكرم بإرسال عرض سعر تفصيلي يشمل الأسعار ومواعيد التسليم وشروط الدفع للبنود الموضحة أدناه:',
          offer: 'بالإشارة إلى طلبكم الكريم، يسعدنا أن نرفق لكم عرض السعر الخاص بالبنود والمواصفات المطلوبة على النحو التالي:',
          followup: 'نود المتابعة مع سيادتكم بشأن الموضوع المذكور أعلاه، وموافاتنا بآخر المستجدات في أقرب وقت ممكن:',
          apology: 'نود الاعتذار الصادق عن أي إزعاج قد تسببنا به بخصوص هذا الأمر، ونؤكد حرصنا الكامل على معالجة الموقف فوراً:',
          thanks: 'نتقدم لسيادتكم بخالص الشكر والتقدير على تعاونكم المثمر ودعمكم المستمر معنا:',
          auth: 'نفيدكم بأننا قد فوّضنا المذكور بياناته أدناه لتمثيلنا وإنهاء الإجراءات اللازمة بخصوص الموضوع المشار إليه:',
          custom: 'نكتب لسيادتكم بخصوص الموضوع الموضح أعلاه:'
        },
        dateLbl: 'التاريخ', subjLbl: 'الموضوع', toLbl: 'إلى'
      },
      en: {
        greet: recipient ? `Dear ${recipient},` : 'Dear Sir/Madam,',
        greetFriendly: recipient ? `Hi ${recipient},` : 'Hello,',
        open: '',
        closeFormal: 'Sincerely,',
        closeFriendly: 'Best regards,',
        closeDirect: 'Kind regards,',
        purposes: {
          rfq: 'We would kindly like to request your best quotation including unit prices, lead time, and payment terms for the following items:',
          offer: 'Further to your inquiry, we are pleased to submit our commercial offer for the requested items as detailed below:',
          followup: 'I am writing to kindly follow up on the subject mentioned above and would appreciate an update at your earliest convenience.',
          apology: 'Please accept our sincere apologies for any inconvenience caused regarding this matter. We are committed to resolving it promptly:',
          thanks: 'Thank you very much for your continued support and productive cooperation on this matter:',
          auth: 'This letter serves to formally authorize the representative mentioned below to act on our behalf regarding:',
          custom: 'I am writing to you regarding the above-mentioned subject:'
        },
        dateLbl: 'Date', subjLbl: 'Subject', toLbl: 'To'
      },
      fr: {
        greet: recipient ? `Madame/Monsieur ${recipient},` : 'Madame, Monsieur,',
        greetFriendly: recipient ? `Bonjour ${recipient},` : 'Bonjour,',
        open: '',
        closeFormal: 'Veuillez agréer, Madame, Monsieur, l’expression de mes salutations distinguées.',
        closeFriendly: 'Cordialement,',
        closeDirect: 'Bien à vous,',
        purposes: {
          rfq: 'Nous vous prions de bien vouloir nous transmettre votre meilleure offre de prix, incluant les délais et conditions de paiement, pour :',
          offer: 'Suite à votre demande, nous avons le plaisir de vous présenter notre offre commerciale pour les éléments suivants :',
          followup: 'Je me permets de revenir vers vous concernant l’objet mentionné ci-dessus afin d’obtenir un retour de votre part :',
          apology: 'Nous vous présentons nos sincères excuses pour tout désagrément occasionné et nous nous engageons à y remédier rapidement :',
          thanks: 'Nous tenons à vous remercier vivement pour votre précieuse collaboration et votre confiance :',
          auth: 'Par la présente, nous autorisons la personne mentionnée ci-dessous à agir en notre nom concernant :',
          custom: 'Je vous écris au sujet mentionné ci-dessus :'
        },
        dateLbl: 'Date', subjLbl: 'Objet', toLbl: 'À'
      },
      es: {
        greet: recipient ? `Estimado/a ${recipient},` : 'Estimado/a Sr./Sra.,',
        greetFriendly: recipient ? `Hola ${recipient},` : 'Hola,',
        open: '',
        closeFormal: 'Atentamente,',
        closeFriendly: 'Saludos cordiales,',
        closeDirect: 'Un cordial saludo,',
        purposes: {
          rfq: 'Por medio de la presente solicitamos atentamente su cotización con precios, tiempos de entrega y condiciones de pago para:',
          offer: 'En respuesta a su solicitud, nos complace presentar nuestra oferta comercial para los siguientes artículos:',
          followup: 'Me comunico con usted para dar seguimiento al asunto mencionado anteriormente y agradecería su pronta respuesta:',
          apology: 'Le pedimos sinceras disculpas por cualquier inconveniente ocasionado y confirmamos que estamos atendiendo el tema de inmediato:',
          thanks: 'Agradecemos sinceramente su valiosa colaboración y apoyo constante:',
          auth: 'Por la presente autorizamos a la persona indicada abajo a actuar en nuestro nombre respecto a:',
          custom: 'Le escribo en relación con el asunto mencionado:'
        },
        dateLbl: 'Fecha', subjLbl: 'Asunto', toLbl: 'Para'
      }
    };

    const pack = T[lang] || T.ar;
    const greeting = tone === 'friendly' ? pack.greetFriendly : pack.greet;
    const closing = tone === 'friendly' ? pack.closeFriendly : tone === 'direct' ? pack.closeDirect : pack.closeFormal;
    const bodyIntro = pack.purposes[purpose] || pack.purposes.custom;

    const lines = [];
    if (kind === 'letter') {
      lines.push(`${pack.dateLbl}: ${dt}`);
      if (org || recipient) lines.push(`${pack.toLbl}: ${[recipient, org].filter(Boolean).join(' — ')}`);
      if (subj) lines.push(`${pack.subjLbl}: ${subj}`);
      lines.push('');
    } else if (subj) {
      lines.push(`${pack.subjLbl}: ${subj}`);
      lines.push('');
    }

    lines.push(greeting);
    if (pack.open) lines.push(pack.open);
    lines.push('');
    lines.push(bodyIntro);
    if (notesBlock) {
      lines.push('');
      lines.push(notesBlock);
    }
    lines.push('');
    lines.push(closing);
    if (sender) lines.push(sender);
    return lines.join('\n');
  }

  /* ---------------- Shared Exporters: Copy / Word (.doc) / PDF ---------------- */
  async function copyText(text) {
    const t = String(text || '').trim();
    if (!t) { UI().toast('لا يوجد نص للنسخ.', 'warn'); return; }
    try {
      await navigator.clipboard.writeText(t);
      UI().toast('تم نسخ النص بنجاح!');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = t;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      UI().toast('تم نسخ النص!');
    }
  }

  function exportDoc({ title, body, lang = 'ar', filenameBase = 'p0p-assistant' }) {
    const content = String(body || '').trim();
    if (!content) { UI().toast('لا يوجد محتوى لتصديره.', 'warn'); return; }
    const esc = UI().escapeHtml;
    const dir = isRtlText(content, lang) ? 'rtl' : 'ltr';
    const align = dir === 'rtl' ? 'right' : 'left';
    const paras = content.split(/\n{2,}/).map((block) =>
      `<p style="margin:0 0 10pt;font-size:12pt;line-height:1.7;white-space:pre-wrap;">${esc(block)}</p>`
    ).join('');

    const html = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" lang="${dir === 'rtl' ? 'ar' : lang}" dir="${dir}">
<head>
<meta charset="UTF-8">
<title>${esc(title || 'p0p Assistant')}</title>
<style>
  body { font-family: 'Cairo', 'Times New Roman', Arial, sans-serif; direction: ${dir}; text-align: ${align}; color: #0f172a; margin: 24pt; }
  h1 { font-size: 16pt; color: #0f766e; border-bottom: 2pt solid #0f766e; padding-bottom: 6pt; margin: 0 0 14pt; }
  .meta { font-size: 9pt; color: #64748b; margin-top: 20pt; border-top: 1pt solid #cbd5e1; padding-top: 6pt; }
</style>
</head>
<body>
  ${title ? `<h1>${esc(title)}</h1>` : ''}
  ${paras}
  <div class="meta">تم الإنشاء عبر p0p Assistant — ${esc(UI().todayDMY())}</div>
</body>
</html>`;

    const blob = new Blob(['\uFEFF' + html], { type: 'application/msword;charset=utf-8' });
    const fname = `${UI().sanitizeFilename(filenameBase, 'p0p-assistant')}.doc`;
    EXP().downloadBlob(blob, fname);
    UI().toast(`تم تحميل ملف Word: ${fname}`);
  }

  async function exportPdf({ title, body, lang = 'ar', filenameBase = 'p0p-assistant' }) {
    const content = String(body || '').trim();
    if (!content) { UI().toast('لا يوجد محتوى لتصديره.', 'warn'); return; }
    const esc = UI().escapeHtml;
    const dir = isRtlText(content, lang) ? 'rtl' : 'ltr';
    const align = dir === 'rtl' ? 'right' : 'left';
    const fname = `${UI().sanitizeFilename(filenameBase, 'p0p-assistant')}.pdf`;

    const wrap = document.createElement('div');
    wrap.style.cssText = `background:#ffffff;color:#0f172a;padding:26px 28px;font-family:'Cairo','Times New Roman',Tahoma,Arial,sans-serif;direction:${dir};text-align:${align};line-height:1.75;width:720px;`;
    wrap.innerHTML = `
      <div style="border-bottom:3px solid #0f766e;padding-bottom:10px;margin-bottom:16px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
        <strong style="font-size:16pt;color:#0f766e;">${esc(title || 'p0p Assistant')}</strong>
        <span style="font-size:9pt;color:#64748b;">${esc(UI().todayDMY())}</span>
      </div>
      <div style="font-size:11.5pt;white-space:pre-wrap;color:#0f172a;">${esc(content)}</div>
      <div style="margin-top:24px;padding-top:8px;border-top:1px solid #cbd5e1;font-size:8.5pt;color:#64748b;display:flex;justify-content:space-between;">
        <span>p0p Assistant</span>
        <span>${esc(UI().todayDMY())}</span>
      </div>
    `;

    // Temporarily mount off-screen so html2canvas renders crisp Arabic shaping
    wrap.style.position = 'fixed';
    wrap.style.left = '-9999px';
    wrap.style.top = '0';
    document.body.appendChild(wrap);

    try {
      if (window.html2pdf) {
        UI().toast('جاري تجهيز ملف PDF...');
        const opt = {
          margin: [10, 10, 10, 10],
          filename: fname,
          image: { type: 'jpeg', quality: 0.96 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff' },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
          pagebreak: { mode: ['avoid-all', 'css', 'legacy'] }
        };
        const blob = await window.html2pdf().set(opt).from(wrap).outputPdf('blob');
        EXP().downloadBlob(blob, fname);
        UI().toast(`تم تحميل ملف PDF: ${fname}`);
      } else {
        // Print fallback: open clean print window
        const w = window.open('', '_blank');
        if (w) {
          w.document.write(`<!DOCTYPE html><html dir="${dir}"><head><meta charset="UTF-8"><title>${esc(title || 'p0p Assistant')}</title></head><body style="margin:0;padding:12px;">${wrap.innerHTML}<script>setTimeout(()=>window.print(),200)<\/script></body></html>`);
          w.document.close();
        } else {
          UI().toast('مكتبة PDF غير محمّلة حالياً. صدّر الملف كـ Word أو اسمح بالنوافذ المنبثقة.', 'warn', 4500);
        }
      }
    } catch (err) {
      UI().toast('تعذّر تصدير PDF: ' + err.message, 'error');
    } finally {
      wrap.remove();
    }
  }

  /* ---------------- Actions ---------------- */
  function setTab(tab) {
    activeTab = tab;
    document.querySelectorAll('[data-as-tab]').forEach((b) => b.classList.toggle('active', b.dataset.asTab === tab));
    document.querySelectorAll('.as-pane').forEach((p) => p.classList.toggle('hidden', p.id !== `as-pane-${tab}`));
  }

  async function runTranslate() {
    if (busy) return;
    const src = $('asTrSrcLang').value;
    const tgt = $('asTrTgtLang').value;
    let text = ($('asTrInput').value || '').trim();
    setBusy(true);
    try {
      // If user attached an image and hasn't extracted text yet (or wants direct vision)
      if (lastTransImage && !text) {
        if (getGeminiConfig().key) {
          setStatus('asTrStatus', 'جاري ترجمة النص مباشرة من الصورة عبر Gemini AI...', 'info');
          const translated = await callGemini({
            prompt: `اقرأ كل النص الموجود داخل هذه الصورة وترجمه بدقة واحترافية إلى لغة (${LANGS[tgt]?.label || tgt}). أرجع الترجمة فقط بدون مقدمات.`,
            imageDataUrl: lastTransImage.dataUrl,
            imageMime: lastTransImage.mime,
            temperature: 0.2
          });
          $('asTrOutput').value = translated;
          $('asTrOutput').dir = LANGS[tgt]?.dir || 'rtl';
          setStatus('asTrStatus', 'تمت ترجمة الصورة بنجاح عبر Gemini AI!', 'ok');
          UI().toast('تمت ترجمة الصورة بنجاح!');
          return;
        }
        text = await extractTextFromImage(lastTransImage.dataUrl, lastTransImage.mime, src, 'asTrStatus');
        $('asTrInput').value = text;
      }

      if (!text) {
        UI().toast('اكتب نصاً أو ارفع صورة للترجمة أولاً.', 'warn');
        setStatus('asTrStatus', '', 'info');
        return;
      }

      setStatus('asTrStatus', `جاري الترجمة إلى ${LANGS[tgt]?.label || tgt}...`, 'info');
      const result = await translateText(text, src, tgt);
      $('asTrOutput').value = result;
      $('asTrOutput').dir = LANGS[tgt]?.dir || 'rtl';
      setStatus('asTrStatus', `تمت الترجمة إلى ${LANGS[tgt]?.label || tgt} بنجاح ✓`, 'ok');
      UI().toast('تمت الترجمة بنجاح!');
    } catch (err) {
      setStatus('asTrStatus', err.message, 'err');
      UI().toast(err.message, 'error', 4500);
    } finally {
      setBusy(false);
    }
  }

  async function runTranslateImageOcr(file) {
    if (!file) return;
    const dataUrl = await fileToDataUrl(file);
    lastTransImage = { dataUrl, mime: file.type || 'image/png' };
    const thumb = $('asTrImgThumb');
    if (thumb) { thumb.src = dataUrl; $('asTrImgPreviewWrap')?.classList.remove('hidden'); }
    // Auto-extract text right away for convenience
    setBusy(true);
    try {
      const txt = await extractTextFromImage(dataUrl, lastTransImage.mime, $('asTrSrcLang').value, 'asTrStatus');
      $('asTrInput').value = txt;
      setStatus('asTrStatus', 'تم استخراج النص من الصورة! اضغط "ترجمة الآن" لترجمته.', 'ok');
      UI().toast('تم استخراج النص من الصورة!');
    } catch (err) {
      setStatus('asTrStatus', err.message, 'err');
      UI().toast(err.message, 'error', 4500);
    } finally {
      setBusy(false);
    }
  }

  function runWriterOffline() {
    const cfg = {
      kind: $('asWrKind').value,
      lang: $('asWrLang').value,
      purpose: $('asWrPurpose').value,
      tone: $('asWrTone').value,
      to: $('asWrTo').value,
      company: $('asWrCompany').value,
      from: $('asWrFrom').value || DB().getSettings().author || '',
      subject: $('asWrSubject').value,
      date: $('asWrDate').value,
      points: $('asWrPoints').value
    };
    const out = buildOfflineDocument(cfg);
    $('asWrOutput').value = out;
    $('asWrOutput').dir = LANGS[cfg.lang]?.dir || 'rtl';
    setStatus('asWrStatus', 'تم إنشاء مسودة جاهزة فوراً (أوفلاين) — يمكنك التعديل عليها ثم تصديرها Word أو PDF.', 'ok');
    UI().toast('تم إنشاء المسودة بنجاح!');
  }

  async function runWriterAI() {
    if (busy) return;
    if (!getGeminiConfig().key) {
      UI().toast('أضف مفتاح Gemini AI من الإعدادات لاستخدام الكتابة الذكية، أو استخدم زر "إنشاء فوري أوفلاين".', 'warn', 4500);
      return;
    }
    const kind = $('asWrKind').value === 'letter' ? 'خطاب رسمي' : 'إيميل احترافي';
    const lang = $('asWrLang').value;
    const prompt = [
      `أنت كاتب مراسلات محترف. اكتب ${kind} متكامل واحترافي بلغة (${LANGS[lang]?.label || lang}) فقط بدون أي مقدمات أو تعليقات.`,
      `الغرض: ${$('asWrPurpose').selectedOptions[0]?.textContent || ''}`,
      `الأسلوب/النبرة: ${$('asWrTone').selectedOptions[0]?.textContent || ''}`,
      $('asWrTo').value ? `المستلم: ${$('asWrTo').value}` : '',
      $('asWrCompany').value ? `الشركة/الجهة: ${$('asWrCompany').value}` : '',
      $('asWrFrom').value ? `المُرسِل: ${$('asWrFrom').value}` : '',
      $('asWrSubject').value ? `الموضوع: ${$('asWrSubject').value}` : '',
      $('asWrDate').value ? `التاريخ: ${$('asWrDate').value}` : '',
      $('asWrPoints').value ? `النقاط المطلوب تضمينها:\n${$('asWrPoints').value}` : ''
    ].filter(Boolean).join('\n');

    setBusy(true);
    setStatus('asWrStatus', 'جاري صياغة الرسالة عبر Gemini AI...', 'info');
    try {
      const text = await callGemini({ prompt, temperature: 0.4 });
      $('asWrOutput').value = text;
      $('asWrOutput').dir = LANGS[lang]?.dir || 'rtl';
      setStatus('asWrStatus', 'تمت الصياغة بنجاح عبر Gemini AI ✓ — يمكنك التعديل والتصدير كـ Word أو PDF.', 'ok');
      UI().toast('تمت كتابة الرسالة بالذكاء الاصطناعي!');
    } catch (err) {
      setStatus('asWrStatus', err.message, 'err');
      UI().toast(err.message, 'error', 4500);
    } finally {
      setBusy(false);
    }
  }

  async function runSumImageOcr(file) {
    if (!file) return;
    const dataUrl = await fileToDataUrl(file);
    lastSumImage = { dataUrl, mime: file.type || 'image/png' };
    const thumb = $('asSumImgThumb');
    if (thumb) { thumb.src = dataUrl; $('asSumImgPreviewWrap')?.classList.remove('hidden'); }
    setBusy(true);
    try {
      const txt = await extractTextFromImage(dataUrl, lastSumImage.mime, 'auto', 'asSumStatus');
      $('asSumInput').value = txt;
      setStatus('asSumStatus', 'تم استخراج النص من الصورة! اضغط "تلخيص الآن" لتلخيصه.', 'ok');
      UI().toast('تم استخراج النص من الصورة!');
    } catch (err) {
      setStatus('asSumStatus', err.message, 'err');
      UI().toast(err.message, 'error', 4500);
    } finally {
      setBusy(false);
    }
  }

  async function runSummarize(useAi = false) {
    if (busy) return;
    const lengthMode = $('asSumLength').value;
    const outLang = $('asSumOutLang').value;
    let text = ($('asSumInput').value || '').trim();

    if (!text && !lastSumImage) {
      UI().toast('اكتب نصاً أو ارفع صورة لتلخيصها أولاً.', 'warn');
      return;
    }

    setBusy(true);
    try {
      if (useAi || (lastSumImage && !text && getGeminiConfig().key)) {
        if (!getGeminiConfig().key) {
          UI().toast('أضف مفتاح Gemini AI من الإعدادات أو استخدم التلخيص الفوري الأوفلاين.', 'warn', 4500);
          return;
        }
        const lenLabel = lengthMode === 'short' ? 'ملخص قصير جداً في نقاط رئيسية مركزة' : lengthMode === 'detailed' ? 'ملخص شامل ومفصّل مع أبرز الأفكار والأرقام' : 'ملخص متوسط واضح ومرتّب';
        const langReq = outLang === 'same' ? 'بنفس لغة النص الأصلي' : `باللغة ${LANGS[outLang]?.label || outLang}`;
        setStatus('asSumStatus', 'جاري التلخيص الذكي عبر Gemini AI...', 'info');
        const prompt = `لخّص النص التالي (${lenLabel}) ${langReq}. أرجع الملخص فقط بدون مقدمات:\n\n${text || '(النص داخل الصورة المرفقة)'}`;
        const out = await callGemini({
          prompt,
          imageDataUrl: !text && lastSumImage ? lastSumImage.dataUrl : null,
          imageMime: lastSumImage?.mime || 'image/png',
          temperature: 0.3
        });
        $('asSumOutput').value = out;
        $('asSumOutput').dir = isRtlText(out, outLang === 'same' ? '' : outLang) ? 'rtl' : 'ltr';
        const sumW = out.split(/\s+/).filter(Boolean).length;
        const origW = text ? text.split(/\s+/).filter(Boolean).length : 0;
        if ($('asSumStats')) $('asSumStats').textContent = origW ? `الأصل: ${origW} كلمة ← الملخص: ${sumW} كلمة (${Math.max(0, Math.round((1 - sumW / origW) * 100))}% اختصار)` : `عدد كلمات الملخص: ${sumW}`;
        setStatus('asSumStatus', 'تم التلخيص بنجاح عبر Gemini AI ✓', 'ok');
        UI().toast('تم تلخيص النص بنجاح!');
        return;
      }

      if (!text && lastSumImage) {
        text = await extractTextFromImage(lastSumImage.dataUrl, lastSumImage.mime, 'auto', 'asSumStatus');
        $('asSumInput').value = text;
      }

      const res = offlineSummarize(text, lengthMode);
      let finalSummary = res.summary;
      if (outLang !== 'same') {
        setStatus('asSumStatus', `تم التلخيص — جاري الترجمة إلى ${LANGS[outLang]?.label}...`, 'info');
        try {
          finalSummary = await translateText(res.summary, 'auto', outLang);
        } catch {}
      }
      $('asSumOutput').value = finalSummary;
      $('asSumOutput').dir = isRtlText(finalSummary, outLang === 'same' ? '' : outLang) ? 'rtl' : 'ltr';
      const pct = res.origWords ? Math.max(0, Math.round((1 - res.sumWords / res.origWords) * 100)) : 0;
      if ($('asSumStats')) $('asSumStats').textContent = `الأصل: ${res.origWords} كلمة ← الملخص: ${res.sumWords} كلمة (${pct}% اختصار)`;
      setStatus('asSumStatus', 'تم تلخيص النص بنجاح (أوفلاين) ✓ — يمكنك تصديره كـ Word أو PDF.', 'ok');
      UI().toast('تم تلخيص النص بنجاح!');
    } catch (err) {
      setStatus('asSumStatus', err.message, 'err');
      UI().toast(err.message, 'error', 4500);
    } finally {
      setBusy(false);
    }
  }

  function updateAiBadge() {
    const badge = $('asAiModeBadge');
    if (!badge) return;
    if (getGeminiConfig().key) {
      badge.className = 'badge ai';
      badge.textContent = 'Gemini AI مفعّل ✓';
    } else {
      badge.className = 'badge ok';
      badge.textContent = 'الوضع المجاني / أوفلاين جاهز';
    }
  }

  /* ---------------- Event Bindings ---------------- */
  function bindEvents() {
    document.querySelectorAll('[data-as-tab]').forEach((b) => {
      b.addEventListener('click', () => setTab(b.dataset.asTab));
    });

    // Translation
    $('asTrSwap')?.addEventListener('click', () => {
      const s = $('asTrSrcLang').value;
      const t = $('asTrTgtLang').value;
      if (s === 'auto') {
        $('asTrSrcLang').value = t;
        $('asTrTgtLang').value = t === 'ar' ? 'en' : 'ar';
      } else {
        $('asTrSrcLang').value = t;
        $('asTrTgtLang').value = s;
      }
      const tmp = $('asTrInput').value;
      $('asTrInput').value = $('asTrOutput').value;
      $('asTrOutput').value = tmp;
      $('asTrInput').dir = LANGS[$('asTrSrcLang').value]?.dir || 'auto';
      $('asTrOutput').dir = LANGS[$('asTrTgtLang').value]?.dir || 'auto';
    });
    $('asTrSrcLang')?.addEventListener('change', (e) => {
      $('asTrInput').dir = e.target.value === 'auto' ? 'auto' : (LANGS[e.target.value]?.dir || 'auto');
    });
    $('asTrBtnPickImg')?.addEventListener('click', () => $('asTrImgInput')?.click());
    $('asTrImgInput')?.addEventListener('change', async (e) => { await runTranslateImageOcr(e.target.files?.[0]); e.target.value = ''; });
    $('asTrBtnClearImg')?.addEventListener('click', () => {
      lastTransImage = null;
      $('asTrImgPreviewWrap')?.classList.add('hidden');
    });
    $('asTrRun')?.addEventListener('click', runTranslate);
    $('asTrCopy')?.addEventListener('click', () => copyText($('asTrOutput').value));
    $('asTrExportDoc')?.addEventListener('click', () => exportDoc({
      title: 'الترجمة — p0p Assistant',
      body: $('asTrOutput').value,
      lang: $('asTrTgtLang').value,
      filenameBase: 'p0p-translation'
    }));
    $('asTrExportPdf')?.addEventListener('click', () => exportPdf({
      title: 'الترجمة — p0p Assistant',
      body: $('asTrOutput').value,
      lang: $('asTrTgtLang').value,
      filenameBase: 'p0p-translation'
    }));

    // Writer
    $('asWrRunOffline')?.addEventListener('click', runWriterOffline);
    $('asWrRunAI')?.addEventListener('click', runWriterAI);
    $('asWrCopy')?.addEventListener('click', () => copyText($('asWrOutput').value));
    $('asWrExportDoc')?.addEventListener('click', () => exportDoc({
      title: $('asWrSubject').value.trim() || ($('asWrKind').value === 'letter' ? 'خطاب رسمي' : 'إيميل'),
      body: $('asWrOutput').value,
      lang: $('asWrLang').value,
      filenameBase: $('asWrSubject').value.trim() || 'p0p-letter'
    }));
    $('asWrExportPdf')?.addEventListener('click', () => exportPdf({
      title: $('asWrSubject').value.trim() || ($('asWrKind').value === 'letter' ? 'خطاب رسمي' : 'إيميل'),
      body: $('asWrOutput').value,
      lang: $('asWrLang').value,
      filenameBase: $('asWrSubject').value.trim() || 'p0p-letter'
    }));

    // Summarizer
    $('asSumBtnPickImg')?.addEventListener('click', () => $('asSumImgInput')?.click());
    $('asSumImgInput')?.addEventListener('change', async (e) => { await runSumImageOcr(e.target.files?.[0]); e.target.value = ''; });
    $('asSumBtnClearImg')?.addEventListener('click', () => {
      lastSumImage = null;
      $('asSumImgPreviewWrap')?.classList.add('hidden');
    });
    $('asSumRunOffline')?.addEventListener('click', () => runSummarize(false));
    $('asSumRunAI')?.addEventListener('click', () => runSummarize(true));
    $('asSumCopy')?.addEventListener('click', () => copyText($('asSumOutput').value));
    $('asSumExportDoc')?.addEventListener('click', () => exportDoc({
      title: 'ملخص النص — p0p Assistant',
      body: $('asSumOutput').value,
      lang: $('asSumOutLang').value === 'same' ? '' : $('asSumOutLang').value,
      filenameBase: 'p0p-summary'
    }));
    $('asSumExportPdf')?.addEventListener('click', () => exportPdf({
      title: 'ملخص النص — p0p Assistant',
      body: $('asSumOutput').value,
      lang: $('asSumOutLang').value === 'same' ? '' : $('asSumOutLang').value,
      filenameBase: 'p0p-summary'
    }));
  }

  function init() {
    if (!$('view-assistant')) return;
    if ($('asWrDate')) {
      $('asWrDate').value = UI().todayDMY();
      UI().bindDateControl('asWrDate');
    }
    const author = DB().getSettings().author;
    if (author && $('asWrFrom') && !$('asWrFrom').value) $('asWrFrom').value = author;
    bindEvents();
    updateAiBadge();
    setTab('translate');
  }

  window.P0P.Assistant = { init, setTab, refreshBadge: updateAiBadge };
})();
