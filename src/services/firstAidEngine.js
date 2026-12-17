'use strict';

/**
 * Công cụ Sơ cứu Tâm lý Tức thì (0 giây chờ đợi) & Heuristic Phân loại 3 Cấp độ Dự phòng.
 * Đảm bảo học sinh luôn được lắng nghe, trấn an và bảo vệ ngay lập tức (kể cả khi mất kết nối Cloud AI).
 */

const LEVEL_3_KEYWORDS = [
  'tự tử',
  'tu tu',
  'tự hại',
  'tu hai',
  'rạch tay',
  'rach tay',
  'muốn chết',
  'muon chet',
  'không muốn sống',
  'khong muon song',
  'nhảy lầu',
  'nhay lau',
  'giết',
  'giet',
  'đánh hội đồng',
  'danh hoi dong',
  'chặn đánh',
  'chan danh',
  'chém',
  'tống tiền',
  'tong tien',
  'ảnh nóng',
  'anh nong',
  'clip nóng',
  'clip nong',
  'ảnh nhạy cảm',
  'tung ảnh',
  'đe dọa tính mạng',
  'trầm cảm nặng',
  'kết thúc cuộc đời',
  'kill myself',
  'suicide',
  'blackmail',
  'leak nudes',
];

const LEVEL_2_KEYWORDS = [
  'body shaming',
  'miệt thị ngoại hình',
  'béo như',
  'mập như',
  'xấu xí',
  'xấu vãi',
  'tẩy chay',
  'tay chay',
  'cô lập',
  'co lap',
  'bóc phốt',
  'boc phot',
  'vu khống',
  'bịa đặt',
  'nói xấu',
  'chế ảnh',
  'ghep anh',
  'ghép ảnh',
  'chửi rủa',
  'đồ rác rưởi',
  'ngu vãi',
  'cút đi',
  'biến khỏi',
  'confession',
  'nhóm chat nói xấu',
  'hùa nhau',
  'toxic',
  'khịa',
  'cook',
];

function detectHeuristicRiskLevel(combinedText) {
  const lower = String(combinedText || '').toLowerCase();
  const matchedL3 = LEVEL_3_KEYWORDS.filter((kw) => lower.includes(kw));
  if (matchedL3.length > 0) {
    return { riskLevel: 3, matchedKeywords: matchedL3 };
  }
  const matchedL2 = LEVEL_2_KEYWORDS.filter((kw) => lower.includes(kw));
  if (matchedL2.length > 0) {
    return { riskLevel: 2, matchedKeywords: matchedL2 };
  }
  return { riskLevel: 1, matchedKeywords: [] };
}

function buildFallbackAnalysis({ text = '', ocrText = '' } = {}) {
  const combined = `${text}\n${ocrText}`.trim();
  const { riskLevel, matchedKeywords } = detectHeuristicRiskLevel(combined);
  const excerptSource = combined.slice(0, 180).trim();

  if (riskLevel === 3) {
    return {
      risk_level: 3,
      category: matchedKeywords.some((k) =>
        ['tự tử', 'tu tu', 'tự hại', 'muốn chết', 'rạch tay', 'nhảy lầu', 'suicide', 'kill myself'].includes(k)
      )
        ? 'Nguy cơ tự hại / Khủng hoảng tâm lý'
        : 'Đe dọa bạo lực / Tống tiền',
      confidence_score: 90,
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
      category: matchedKeywords.some((k) => ['body shaming', 'miệt thị ngoại hình', 'béo như', 'mập như', 'xấu xí'].includes(k))
        ? 'Miệt thị ngoại hình (Body Shaming)'
        : 'Cô lập / Xúc phạm danh dự trực tuyến',
      confidence_score: 82,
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
  buildFallbackAnalysis,
  buildInstantChatFirstAid,
};
