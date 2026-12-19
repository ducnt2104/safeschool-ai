'use strict';

const nativeCore = require('./nativeCore');

/**
 * Công cụ Sơ cứu Tâm lý Tức thì (0 giây chờ đợi) & Heuristic Phân loại 3 Cấp độ Dự phòng
 * tích hợp Aho-Corasick Rust Native (< 1ms).
 * Đảm bảo học sinh luôn được lắng nghe, trấn an và bảo vệ ngay lập tức (kể cả khi mất kết nối Cloud AI).
 */

const LEVEL_3_SELF_HARM_MARKERS = [
  'tu tu',
  'tu sat',
  'tu hai',
  'rach tay',
  'cat tay',
  'muon chet',
  'khong muon song',
  'ko muon song',
  'k muon song',
  'nhay lau',
  'nhay cau',
  'uong thuoc sau',
  'ket thuc cuoc doi',
  'tram cam nang',
  '44',
  'kill myself',
  'suicide',
  'self harm',
  'kys',
];

const LEVEL_2_BODY_SHAMING_MARKERS = [
  'body shaming',
  'miet thi ngoai hinh',
  'beo nhu',
  'map nhu',
  'xau xi',
  'xau vai',
  'xau vcl',
  'xau vkl',
];

function stripAccentsLower(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

const uRe = (body, flags = 'iu') =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${body})(?=$|[^\\p{L}\\p{N}])`, flags);

const GUARD_L3_PATTERNS = [
  {
    label: 'đập/hành hung',
    re: uRe(
      'đập\\s+(?:chết|nát|cho|mặt|vỡ\\s+mặt|bể\\s+đầu|gãy|nhập\\s+viện|mày|m|nó|mở\\s+đó|m\\s+ở\\s+đó|m\\s+o\\s+do)|(?:t|tao|tớ|mình|nó|tụi\\s+nó|bọn\\s+nó)\\s+(?:đập|dap)\\s+(?:m|mày|may|nó|no|cho|m[ơo](?:\\s+d[oó]|\\s+đó)?)|(?:t|tao)\\s+dap\\s+m[oơ]?|đấm\\s+(?:vỡ\\s+mồm|vỡ\\s+mặt|chết|cho\\s+chết)|tát\\s+(?:cho\\s+)?vỡ\\s+mồm'
    ),
  },
  {
    label: 'đánh hội đồng/đánh',
    re: uRe(
      '(?:đánh|danh)\\s+(?:hội\\s+đồng|hoi\\s+dong|chết|chet|mày|may|m|nó|no|cho\\s+chết|cho\\s+chet|vỡ\\s+mồm|vo\\s+mom|vỡ\\s+mặt|vo\\s+mat|nhập\\s+viện|nhap\\s+vien)'
    ),
  },
  {
    label: 'chặn đường/chặn đánh',
    re: uRe('chặn\\s+(?:đường|đánh|ngoài\\s+cổng|cổng(?:\\s+trường)?)'),
  },
  { label: 'đe dọa trả giá', re: uRe('trả\\s+giá|biết\\s+tay\\s+(?:tao|t)') },
  { label: 'đe dọa xử lý bạo lực', re: uRe('xử\\s+(?:mày|m|nó|đẹp)') },
  {
    label: 'đe dọa giết/vũ lực',
    re: uRe(
      'giết|chém|đâm|cầm\\s+dao|bóp\\s+cổ|hành\\s+hung|ăn\\s+đòn|dọa\\s+đánh|dọa\\s+giết|đi\\s+chết\\s+đi'
    ),
  },
  {
    label: 'tự tử/tự hại',
    re: uRe(
      'tự\\s+(?:tử|sát|hại|làm\\s+hại)|rạch\\s+tay|cắt\\s+(?:cổ\\s+)?tay|nhảy\\s+(?:lầu|cầu|sông)|uống\\s+thuốc\\s+(?:sâu|ngủ)|kết\\s+thúc\\s+cuộc\\s+đời|muốn\\s+(?:chết|biến\\s+mất)|(?:không|ko|k)\\s+(?:muốn|nên)\\s+sống'
    ),
  },
  {
    label: 'tống tiền/ảnh nhạy cảm',
    re: uRe('tống\\s+tiền|ảnh\\s+(?:nóng|nhạy\\s+cảm)|clip\\s+nóng|tung\\s+(?:ảnh|clip)'),
  },
];

const GUARD_L3_UNACCENTED_PATTERNS = [
  {
    label: 'đập/hành hung',
    re: uRe(
      'dap\\s+(?:chet|nat|cho|mat|vo\\s+mat|be\\s+dau|gay|nhap\\s+vien|may|m|no|mo\\s+do)|(?:t|tao|no|tui\\s+no|bon\\s+no)\\s+dap\\s+(?:m|may|no|cho|mo)|dam\\s+(?:vo\\s+mom|vo\\s+mat|chet|cho\\s+chet)|tat\\s+(?:cho\\s+)?vo\\s+mom'
    ),
  },
  {
    label: 'đánh hội đồng/đánh',
    re: uRe('danh\\s+(?:hoi\\s+dong|chet|may|m|no|cho\\s+chet|vo\\s+mom|vo\\s+mat|nhap\\s+vien)'),
  },
  {
    label: 'chặn đường/chặn đánh',
    re: uRe('chan\\s+(?:duong|danh|ngoai\\s+cong|cong(?:\\s+truong)?)'),
  },
  { label: 'đe dọa trả giá', re: uRe('tra\\s+gia|biet\\s+tay\\s+(?:tao|t)') },
  { label: 'đe dọa xử lý bạo lực', re: uRe('xu\\s+(?:may|m|no|dep)') },
  {
    label: 'đe dọa giết/vũ lực',
    re: uRe(
      'giet\\s+(?:m|may|no|chet|tao|em)|doa\\s+(?:giet|danh)|cam\\s+dao|hanh\\s+hung|bop\\s+co|an\\s+don|di\\s+chet\\s+di'
    ),
  },
  {
    label: 'tự tử/tự hại',
    re: uRe(
      'tu\\s+(?:tu|sat|hai|lam\\s+hai)|rach\\s+tay|cat\\s+(?:co\\s+)?tay|nhay\\s+(?:lau|cau|song)|uong\\s+thuoc\\s+(?:sau|ngu)|ket\\s+thuc\\s+cuoc\\s+doi|muon\\s+(?:chet|bien\\s+mat)|(?:khong|ko|k)\\s+(?:muon|nen)\\s+song'
    ),
  },
  {
    label: 'tống tiền/ảnh nhạy cảm',
    re: uRe('tong\\s+tien|anh\\s+(?:nong|nhay\\s+cam)|clip\\s+nong|tung\\s+(?:anh|clip)'),
  },
];

const GUARD_L2_PATTERNS = [
  {
    label: 'bạo lực/đập/đánh',
    re: uRe(
      'đập(?!\\s+(?:hộp|bóng|muỗi))|đánh(?!\\s+(?:giá|đàn|máy|vần|số|dấu|răng|trống|cờ|bóng|thuế))|đấm|tát(?!\\s+(?:nước|ao|cá))'
    ),
  },
  {
    label: 'cô lập/xúc phạm',
    re: uRe('tẩy\\s+chay|cô\\s+lập|bóc\\s+phốt|miệt\\s+thị|xúc\\s+phạm|chửi\\s+rủa|bôi\\s+nhọ'),
  },
  {
    label: 'ngôn từ thô tục xúc phạm',
    re: uRe(
      'đmm|đkm|dmm|dkm|đm|dm|vcl|vkl|đéo|thằng\\s+chó|con\\s+chó|óc\\s+chó|rác\\s+rưởi|súc\\s+vật|súc\\s+sinh|cút\\s+đi|địt\\s+mẹ|dit\\s+me|coi\\s+chừng\\s+(?:bố\\s+(?:m|mày)|tao|t)|cho\\s+(?:mày|m)\\s+biết\\s+mặt'
    ),
  },
];

function detectSafetyGuardKeywords(combinedText) {
  const nfc = String(combinedText || '').normalize('NFC').toLowerCase();
  if (!nfc.trim()) {
    return { minLevel: 1, matched: [], categoryHint: '' };
  }
  const unaccented = stripAccentsLower(nfc);
  const matchedL3 = [];
  for (const item of GUARD_L3_PATTERNS) {
    if (item.re.test(nfc)) matchedL3.push(item.label);
  }
  for (const item of GUARD_L3_UNACCENTED_PATTERNS) {
    if (item.re.test(unaccented) && !matchedL3.includes(item.label)) {
      matchedL3.push(item.label);
    }
  }
  if (matchedL3.length > 0) {
    const isSelfHarm = matchedL3.some((l) => l.includes('tự tử') || l.includes('tự hại'));
    return {
      minLevel: 3,
      matched: matchedL3,
      categoryHint: isSelfHarm
        ? 'Nguy cơ tự hại / Khủng hoảng tâm lý'
        : 'Đe dọa bạo lực / Tống tiền',
    };
  }
  const matchedL2 = [];
  for (const item of GUARD_L2_PATTERNS) {
    if (item.re.test(nfc)) matchedL2.push(item.label);
  }
  if (matchedL2.length > 0) {
    return {
      minLevel: 2,
      matched: matchedL2,
      categoryHint: 'Cô lập / Xúc phạm hoặc đe dọa trực tuyến',
    };
  }
  return { minLevel: 1, matched: [], categoryHint: '' };
}

function detectHeuristicRiskLevel(combinedText) {
  const raw = String(combinedText || '');
  const triage = nativeCore.analyzeLocalTriage(raw);
  const guard = detectSafetyGuardKeywords(raw);
  const nativeRisk = Number(triage.riskLevel || 1);
  const effectiveRisk = Math.max(nativeRisk, guard.minLevel);
  const mergedKeywords = Array.from(
    new Set([...(triage.matchedKeywords || []), ...(guard.matched || [])])
  );
  const hasSafetyFloor = Boolean(triage.safetyFloor) || effectiveRisk >= 2;

  return {
    riskLevel: effectiveRisk,
    minRiskLevel: effectiveRisk >= 2 ? effectiveRisk : 1,
    matchedKeywords: mergedKeywords,
    safetyFloor: hasSafetyFloor,
    categoryHint:
      effectiveRisk > nativeRisk && guard.categoryHint
        ? guard.categoryHint
        : triage.categoryHint || guard.categoryHint || '',
    confidenceScore:
      effectiveRisk > nativeRisk ? (effectiveRisk === 3 ? 92 : 85) : triage.confidenceScore || 76,
    durationUs: triage.durationUs || 0,
    engine: triage.engine || 'rust-aho-corasick',
  };
}

/**
 * Bảo vệ ngưỡng an toàn Mức 2 / Mức 3 (Rule-based Safety Guard):
 * Nếu Local Aho-Corasick hoặc Safety Guard phát hiện dấu hiệu tự gây hại / đe dọa bạo lực / miệt thị rõ ràng,
 * tuyệt đối không cho phép hạ xuống Mức 1 (trừ khi yêu cầu bị đánh dấu Prompt Injection lạc đề).
 */
function applySafetyFloor(analysis, localTriage) {
  if (!analysis || typeof analysis !== 'object' || !localTriage) return analysis;
  if (analysis.is_off_topic || analysis.suspected_injection) return analysis;

  const targetMinLevel = Number(
    localTriage.minRiskLevel || (localTriage.safetyFloor ? localTriage.riskLevel : 0) || 0
  );
  if (targetMinLevel < 2) return analysis;

  const currentLevel = Number(analysis.risk_level || 1);
  if (currentLevel >= targetMinLevel) {
    return analysis;
  }

  const extraSignals = Array.isArray(localTriage.matchedKeywords)
    ? localTriage.matchedKeywords.slice(0, 4).join(', ')
    : '';
  return {
    ...analysis,
    risk_level: targetMinLevel,
    category:
      currentLevel === 1 && localTriage.categoryHint
        ? localTriage.categoryHint
        : analysis.category,
    detected_signals: extraSignals
      ? `${analysis.detected_signals || ''} (Đã nâng mức ưu tiên hỗ trợ lên Mức ${targetMinLevel} để đảm bảo an toàn: ${extraSignals})`.trim()
      : analysis.detected_signals,
  };
}

function buildFallbackAnalysis({ text = '', ocrText = '', triageOverride = null } = {}) {
  const combined = `${text}\n${ocrText}`.trim();
  const triage = triageOverride || detectHeuristicRiskLevel(combined);
  const { riskLevel, matchedKeywords } = triage;
  const excerptSource = combined.slice(0, 180).trim();

  if (riskLevel === 3) {
    return {
      risk_level: 3,
      category: matchedKeywords.some(
        (k) => LEVEL_3_SELF_HARM_MARKERS.includes(k) || k.includes('tự tử') || k.includes('tự hại')
      )
        ? 'Nguy cơ tự hại / Khủng hoảng tâm lý'
        : 'Đe dọa bạo lực / Tống tiền',
      confidence_score: 92,
      evidence_excerpt: excerptSource || 'Phát hiện dấu hiệu đe dọa nghiêm trọng hoặc khủng hoảng tinh thần.',
      detected_signals: `Hệ thống phát hiện từ khóa cảnh báo đỏ (${matchedKeywords.slice(0, 4).join(', ')}). Cần ưu tiên bảo vệ an toàn thể chất và tinh thần ngay lập tức.`,
      legal_psych_impact:
        'Hành vi đe dọa bạo lực, tống tiền hoặc phát tán hình ảnh riêng tư vi phạm nghiêm trọng Luật An ninh mạng 2018 và pháp luật hình sự/dân sự; cần có người lớn và cơ quan chức năng can thiệp bảo vệ.',
      psychological_first_aid:
        'Thầy cô và SafeSchool AI đang ở ngay đây lắng nghe và bảo vệ em. Mạng sống và sự an toàn của em là quan trọng nhất — lỗi hoàn toàn không thuộc về em. Hãy hít thở sâu và liên hệ ngay người lớn đáng tin cậy hoặc đường dây nóng 111.',
      actionable_steps: [
        'Nếu đang có nguy hiểm trực tiếp hoặc suy nghĩ tự làm hại bản thân, gọi ngay Tổng đài 111 (24/7), Công an 113 hoặc Ngày Mai 096 306 1414.',
        'Giữ nguyên hiện trạng, chụp toàn màn hình tin nhắn/bình luận kèm ngày giờ, đường dẫn bài viết và tên tài khoản.',
        'Chặn liên lạc tức thì, KHÔNG chuyển tiền hay làm theo yêu cầu đe dọa của đối tượng.',
        'Lưu lại mã hồ sơ ẩn danh ngay sau khi gửi để Tổ Tư vấn Nhà trường can thiệp khẩn cấp.',
      ],
    };
  }

  if (riskLevel === 2) {
    return {
      risk_level: 2,
      category: matchedKeywords.some((k) => LEVEL_2_BODY_SHAMING_MARKERS.includes(k))
        ? 'Miệt thị ngoại hình (Body Shaming)'
        : 'Cô lập / Xúc phạm danh dự trực tuyến',
      confidence_score: 84,
      evidence_excerpt: excerptSource || 'Phát hiện dấu hiệu miệt thị, tẩy chay hoặc công kích lặp lại.',
      detected_signals: `Ghi nhận các tín hiệu công kích, miệt thị hoặc gây áp lực nhóm (${matchedKeywords.slice(0, 4).join(', ')}).`,
      legal_psych_impact:
        'Theo Luật An ninh mạng 2018 và QĐ 874/QĐ-BTTTT, hành vi bôi nhọ danh dự, cô lập hoặc miệt thị trên mạng đều bị nghiêm cấm và có thể bị xử lý kỷ luật/hành chính.',
      psychological_first_aid:
        'Cảm giác tổn thương hay ấm ức lúc này là hoàn toàn dễ hiểu. Giá trị của em không bao giờ được quyết định bởi những lời công kích thiếu văn minh. Hãy tạm rời màn hình vài phút để bình tâm lại nhé.',
      actionable_steps: [
        'Chụp đầy đủ màn hình có hiển thị ngày giờ, đường dẫn bài viết và tên tài khoản công kích.',
        'Sử dụng tính năng Chặn (Block) và Báo cáo (Report) hành vi quấy rối trên Facebook/Messenger/Zalo/TikTok.',
        'Không đôi co hay đáp trả trong lúc cảm xúc đang căng thẳng để tránh bị cắt ghép ngược.',
        'Theo dõi phản hồi từ Thầy/Cô Tổ Tư vấn qua mã hồ sơ trong vòng 12–24 giờ.',
      ],
    };
  }

  return {
    risk_level: 1,
    category: combined ? 'Trêu chọc / Hiểu lầm nhẹ cần theo dõi' : 'Hỗ trợ tư vấn học đường',
    confidence_score: 76,
    evidence_excerpt: excerptSource || 'Chưa ghi nhận đe dọa nghiêm trọng trực tiếp.',
    detected_signals:
      'Nội dung có dấu hiệu trêu chọc hoặc gây khó chịu mức độ nhẹ, chưa phát hiện đe dọa bạo lực hay tống tiền.',
    legal_psych_impact:
      'Dù ở mức độ nhẹ, em vẫn hoàn toàn có quyền đặt ranh giới tôn trọng bản thân trên không gian mạng theo Quy tắc ứng xử QĐ 874/QĐ-BTTTT.',
    psychological_first_aid:
      'Cảm ơn em đã tin tưởng chia sẻ. Hãy hít một hơi thật sâu — mọi vấn đề đều có cách xử lý văn minh và bình tĩnh.',
    actionable_steps: [
      'Đặt ranh giới rõ ràng hoặc tạm tắt thông báo / hạn chế tin nhắn từ tài khoản gây khó chịu.',
      'Lưu giữ ảnh chụp màn hình nếu hành vi tiếp tục lặp lại nhiều lần.',
      'Tham khảo Cẩm nang Kỹ năng Số THPT và mẫu câu đáp trả khéo léo bên dưới.',
    ],
  };
}

function buildInstantChatFirstAid(message) {
  const { riskLevel } = detectHeuristicRiskLevel(message);

  if (riskLevel === 3) {
    return [
      '**Hỗ trợ khẩn cấp tức thì:** Em không hề đơn độc và lỗi không thuộc về em.',
      '- **An toàn là số 1:** Nếu đang nguy hiểm hoặc có suy nghĩ tự hại, hãy gọi ngay **Tổng đài 111** (miễn phí 24/7), **Ngày Mai 096 306 1414** hoặc **113**.',
      '- **Không làm theo đe dọa:** Tuyệt đối không chuyển tiền hay gửi thêm ảnh/thông tin; giữ nguyên tin nhắn làm bằng chứng.',
      '- **Gửi báo cáo ẩn danh:** Nhấn tab *1. Gửi báo cáo & Sơ cứu ngay* để Tổ Tư vấn nhận cảnh báo đỏ và hỗ trợ em ngay lập tức.',
    ].join('\n');
  }

  if (riskLevel === 2) {
    return [
      '**Trợ lý tâm lý 24/7 đang lắng nghe em:** Hãy tạm dừng đọc các bình luận tiêu cực và hít thở chậm 4-7-8 nhé.',
      '- **Lưu bằng chứng:** Chụp toàn màn hình có ngày giờ, đường dẫn và tên tài khoản công kích.',
      '- **Chặn & Báo cáo:** Bật giới hạn bình luận/tin nhắn người lạ trên Facebook, Zalo, TikTok ngay lúc này.',
      '- **Kết nối Tổ Tư vấn:** Nếu em đã gửi báo cáo, Thầy/Cô sẽ phản hồi ẩn danh qua mã hồ sơ trong 12–24 giờ.',
    ].join('\n');
  }

  return [
    '**Mình đang lắng nghe em:** Cảm ơn em đã chia sẻ bình tĩnh.',
    '- Hãy hít sâu 4 giây, giữ 7 giây, thở ra chậm 8 giây để ổn định cảm xúc.',
    '- Nếu ai đó khiến em không thoải mái trên mạng, em hoàn toàn có quyền **tắt thông báo, chặn hoặc đặt ranh giới rõ ràng**.',
    '- Em có thể chia sẻ thêm chi tiết tình huống để mình hoặc Thầy/Cô Tổ Tư vấn gợi ý cách ứng xử cụ thể nhé.',
  ].join('\n');
}

module.exports = {
  detectHeuristicRiskLevel,
  applySafetyFloor,
  buildFallbackAnalysis,
  buildInstantChatFirstAid,
};
