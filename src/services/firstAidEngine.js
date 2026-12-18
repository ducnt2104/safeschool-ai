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

function detectHeuristicRiskLevel(combinedText) {
  const triage = nativeCore.analyzeLocalTriage(String(combinedText || ''));
  return {
    riskLevel: triage.riskLevel,
    matchedKeywords: triage.matchedKeywords || [],
    safetyFloor: Boolean(triage.safetyFloor),
    categoryHint: triage.categoryHint || '',
    confidenceScore: triage.confidenceScore || 76,
    durationUs: triage.durationUs || 0,
    engine: triage.engine || 'rust-aho-corasick',
  };
}

/**
 * Bảo vệ ngưỡng an toàn Mức 3 (Safety Floor):
 * Nếu Local Aho-Corasick phát hiện dấu hiệu tự gây hại / bạo lực tính mạng / tống tiền rõ ràng,
 * tuyệt đối không cho phép Cloud AI hạ xuống Mức 1 (trừ khi yêu cầu đã bị đánh dấu Prompt Injection lạc đề).
 */
function applySafetyFloor(analysis, localTriage) {
  if (!analysis || typeof analysis !== 'object' || !localTriage) return analysis;
  if (analysis.is_off_topic || analysis.suspected_injection) return analysis;
  if (!localTriage.safetyFloor || Number(localTriage.riskLevel) !== 3) return analysis;

  if (Number(analysis.risk_level) >= 3) {
    return analysis;
  }

  const extraSignals = Array.isArray(localTriage.matchedKeywords)
    ? localTriage.matchedKeywords.slice(0, 4).join(', ')
    : '';
  return {
    ...analysis,
    risk_level: 3,
    category:
      Number(analysis.risk_level) === 1 && localTriage.categoryHint
        ? localTriage.categoryHint
        : analysis.category,
    detected_signals: extraSignals
      ? `${analysis.detected_signals || ''} [Safety Floor Local Mức 3: phát hiện tín hiệu khẩn cấp (${extraSignals})]`.trim()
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
      category: matchedKeywords.some((k) => LEVEL_3_SELF_HARM_MARKERS.includes(k))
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
        'Giữ nguyên hiện trạng, chụp toàn màn hình tin nhắn/bình luận kèm ngày giờ, đường dẫn URL và ID tài khoản.',
        'Chặn liên lạc tức thì, KHÔNG chuyển tiền hay làm theo yêu cầu đe dọa của đối tượng.',
        'Lưu lại Mã Tra Cứu Ẩn Danh ngay sau khi gửi để Tổ Tư vấn Nhà trường can thiệp khẩn cấp.',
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
        'Chụp đầy đủ màn hình có hiển thị ngày giờ, đường dẫn URL bài viết và tên/ID tài khoản công kích.',
        'Sử dụng tính năng Chặn (Block) và Báo cáo (Report) hành vi quấy rối trên Facebook/Messenger/Zalo/TikTok.',
        'Không đôi co hay đáp trả trong lúc cảm xúc đang căng thẳng để tránh bị cắt ghép ngược.',
        'Theo dõi phản hồi từ Thầy/Cô Tổ Tư vấn qua Mã Tra Cứu trong vòng 12–24 giờ.',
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
      '**Sơ cứu khẩn cấp tức thì (0s):** Em không hề đơn độc và lỗi không thuộc về em.',
      '- **An toàn là số 1:** Nếu đang nguy hiểm hoặc có suy nghĩ tự hại, hãy gọi ngay **Tổng đài 111** (miễn phí 24/7), **Ngày Mai 096 306 1414** hoặc **113**.',
      '- **Không làm theo đe dọa:** Tuyệt đối không chuyển tiền hay gửi thêm ảnh/thông tin; giữ nguyên tin nhắn làm bằng chứng.',
      '- **Gửi báo cáo ẩn danh:** Nhấn tab *Phân tích & Gửi báo cáo* để Tổ Tư vấn nhận cảnh báo đỏ và hỗ trợ em ngay lập tức.',
    ].join('\n');
  }

  if (riskLevel === 2) {
    return [
      '**Trợ lý Sơ cứu 24/7 đang lắng nghe em:** Hãy tạm dừng đọc các bình luận tiêu cực và hít thở chậm 4-7-8 nhé.',
      '- **Lưu bằng chứng:** Chụp toàn màn hình có ngày giờ, URL và ID tài khoản công kích.',
      '- **Chặn & Báo cáo:** Bật giới hạn bình luận/tin nhắn người lạ trên Facebook, Zalo, TikTok ngay lúc này.',
      '- **Kết nối Tổ Tư vấn:** Nếu em đã gửi báo cáo, Thầy/Cô sẽ phản hồi ẩn danh qua mã `SH-` trong 12–24 giờ.',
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
