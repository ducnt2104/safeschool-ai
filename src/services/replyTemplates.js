'use strict';

const ALLOWED_CASE_TAGS = [
  'Body Shaming',
  'Tẩy chay/Cô lập',
  'Đe dọa bạo lực',
  'Tống tiền/Ảnh nhạy cảm',
  'Khủng hoảng tâm lý',
  'Tin báo giả/Spam',
];

const QUICK_REPLY_TEMPLATES = [
  {
    id: 'tpl-intake-reassure',
    title: 'Tiếp nhận & Trấn an ban đầu',
    tag: 'Khủng hoảng tâm lý',
    content:
      'Thầy/Cô Tổ Tư vấn Tâm lý đã tiếp nhận hồ sơ ẩn danh của em. Cảm ơn em đã dũng cảm lên tiếng — lỗi hoàn toàn không thuộc về em. Em hãy giữ nguyên các ảnh chụp màn hình kèm ngày giờ, và nhắn thêm tại đây bất cứ điều gì em đang lo lắng nhé.',
  },
  {
    id: 'tpl-body-shaming',
    title: 'Phản hồi Miệt thị ngoại hình (Body Shaming)',
    tag: 'Body Shaming',
    content:
      'Không ai có quyền phán xét hay chế giễu ngoại hình của em. Em hãy tạm tắt thông báo và chặn/báo cáo tài khoản công kích trên mạng xã hội, đồng thời lưu lại ảnh chụp đường dẫn bài viết. Tổ Tư vấn sẽ đồng hành cùng em để bảo vệ môi trường học đường tôn trọng và an toàn.',
  },
  {
    id: 'tpl-isolation',
    title: 'Phản hồi Tẩy chay / Cô lập nhóm',
    tag: 'Tẩy chay/Cô lập',
    content:
      'Cảm giác bị cô lập trong nhóm lớp thật sự rất nặng nề, nhưng em không hề đơn độc. Em hãy chia sẻ thêm với Tổ Tư vấn về thời điểm và kênh xảy ra sự việc (Zalo/Messenger/trực tiếp) để thầy cô có phương án hỗ trợ hòa giải hoặc can thiệp tế nhị mà vẫn bảo mật tuyệt đối thông tin cho em.',
  },
  {
    id: 'tpl-threat-violence',
    title: 'Can thiệp khẩn Đe dọa bạo lực',
    tag: 'Đe dọa bạo lực',
    content:
      'Đây là tình huống cần ưu tiên bảo vệ an toàn thể chất ngay lập tức. Em tuyệt đối không đi một mình tới nơi hẹn hay đôi co với đối tượng. Hãy báo ngay cho người lớn đáng tin cậy, giáo viên chủ nhiệm hoặc gọi Tổng đài 111 / Công an 113 nếu có nguy cơ trực tiếp, và phản hồi lại cho thầy cô ngay tại kênh này.',
  },
  {
    id: 'tpl-blackmail-nudes',
    title: 'Hướng dẫn xử lý Tống tiền / Ảnh nhạy cảm',
    tag: 'Tống tiền/Ảnh nhạy cảm',
    content:
      'Tuyệt đối KHÔNG chuyển tiền, KHÔNG gửi thêm hình ảnh và KHÔNG làm theo bất kỳ yêu cầu uy hiếp nào của đối tượng. Em hãy chụp lại toàn bộ tin nhắn đe dọa, ID tài khoản và số tài khoản liên quan (nếu có), sau đó liên hệ ngay Tổng đài 111 (24/7) và Tổ Tư vấn để phối hợp xử lý theo quy định pháp luật.',
  },
  {
    id: 'tpl-false-spam-notice',
    title: 'Nhắc nhở sử dụng kênh hỗ trợ đúng mục đích',
    tag: 'Tin báo giả/Spam',
    content:
      'Hệ thống ghi nhận nội dung gửi lên chưa rõ ràng hoặc có dấu hiệu thử nghiệm. Kênh SafeSchool AI được dành để hỗ trợ kịp thời các bạn học sinh đang gặp khó khăn thực sự. Nếu em thật sự cần giúp đỡ, hãy mô tả rõ tình huống để thầy cô hỗ trợ em nhé.',
  },
];

module.exports = {
  ALLOWED_CASE_TAGS,
  QUICK_REPLY_TEMPLATES,
};
