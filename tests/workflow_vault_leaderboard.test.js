'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createApp } = require('../server');
const { createMemoryDatabase } = require('../database');
const { createApiKeyPool } = require('../src/services/apiKeyPool');
const cryptoVault = require('../src/services/cryptoVault');

function makeAnalysisStub(overrides = {}) {
  return {
    risk_level: 2,
    is_off_topic: false,
    suspected_injection: false,
    summary: 'Phát hiện hành vi công kích và cô lập trong nhóm lớp.',
    reply: 'SafeSchool AI và Tổ Tư vấn luôn đồng hành bảo vệ bạn.',
    category: 'Cô lập tập thể',
    confidence_score: 94,
    evidence_excerpt: 'Bình luận tẩy chay và xúc phạm ngoại hình.',
    detected_signals: 'Ngôn từ xúc phạm lặp lại.',
    legal_psych_impact: 'Vi phạm Luật An ninh mạng 2018 & QĐ 874/QĐ-BTTTT.',
    psychological_first_aid: 'Bạn không đơn độc, hãy hít thở sâu và giữ bằng chứng.',
    actionable_steps: ['Lưu giữ ảnh chụp màn hình.', 'Chặn tài khoản làm phiền.'],
    ...overrides,
  };
}

async function startTestServer(options = {}) {
  const tokenPepper = options.tokenPepper || crypto.randomBytes(32).toString('hex');
  const dataEncryptionKey = options.dataEncryptionKey || crypto.randomBytes(32).toString('hex');
  const db = options.db || createMemoryDatabase({ dataEncryptionKey, tokenPepper });

  await db.seedDefaultSuperAdmin({
    username: options.adminUser || 'admin',
    password: options.adminPass || 'SuperAdmin@2026!',
    fullName: 'Tổ trưởng Tổ tư vấn',
  });

  const apiKeyPool = createApiKeyPool(options.geminiApiKeys || 'test-key-alpha');
  const aiRunner = options.aiRunner || {
    async analyze() {
      return {
        ...makeAnalysisStub(),
        __modelUsed: 'gemini-3.1-flash-lite-preview',
      };
    },
    async chat() {
      return {
        modelUsed: 'gemini-3.1-flash-lite-preview',
        reply: 'Mình đang lắng nghe bạn, hãy chia sẻ thêm nhé.',
        interactionId: 'int-workflow-test',
        is_off_topic: false,
        guarded: false,
      };
    },
  };

  const { app } = createApp({
    db,
    jwtSecret: options.jwtSecret || crypto.randomBytes(32).toString('hex'),
    tokenPepper,
    dataEncryptionKey,
    apiKeyPool,
    aiRunner,
    ocrEnabled: false,
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function request(urlPath, { method = 'GET', headers = {}, body } = {}) {
    const reqHeaders = { ...headers };
    let payload;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders['content-type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  async function loginAs(username, password) {
    const r = await request('/api/auth/login', {
      method: 'POST',
      body: { username, password },
    });
    assert.equal(r.status, 200);
    return {
      user: r.data.user,
      headers: { authorization: `Bearer ${r.data.token}` },
    };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }

  return { baseUrl, db, tokenPepper, dataEncryptionKey, request, loginAs, close };
}

test('Phase 3 Lifecycle: 6-state workflow, Student Reopen, Feedback + Bayesian Leaderboard, Token Shredding & Sealed Vault Break-Glass', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const admin = await ctx.loginAs('admin', 'SuperAdmin@2026!');

  // Tạo 2 tài khoản COUNSELOR để kiểm thử Leaderboard + RBAC comment scoping
  async function createCounselor(username, fullName, password) {
    const created = await ctx.request('/api/admin/users', {
      method: 'POST',
      headers: admin.headers,
      body: { username, fullName, password, role: 'COUNSELOR' },
    });
    assert.equal(created.status, 201);
    const firstLogin = await ctx.loginAs(username, password);
    const chg = await ctx.request('/api/auth/change-password', {
      method: 'POST',
      headers: firstLogin.headers,
      body: { newPassword: `${password}_New1!` },
    });
    assert.equal(chg.status, 200);
    return {
      id: created.data.user.id,
      headers: { authorization: `Bearer ${chg.data.token}` },
      username,
      fullName,
    };
  }

  const c1 = await createCounselor('c_hoa', 'Cô Hoa - Tâm lý', 'CounselorHoa@2026!');
  const c2 = await createCounselor('c_minh', 'Thầy Minh - Đoàn', 'CounselorMinh@2026!');

  // 1. Học sinh gửi báo cáo mới -> status = NEW, statusHistory có 1 bước khởi tạo
  const r1Create = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '10',
      text: 'Nhóm chat lớp em đăng ảnh chế giễu ngoại hình khiến em rất buồn và sợ đi học.',
      student_note: 'Mong thầy cô giúp em xử lý kín đáo ạ.',
      pin: '2468',
    },
  });
  assert.equal(r1Create.status, 201);
  const token1 = r1Create.data.report.tokenId;
  const case1 = r1Create.data.report.caseCode;
  assert.equal(r1Create.data.report.status, 'NEW');

  // 2. Tư vấn viên nhận ca -> IN_PROGRESS; gửi tin nhắn đánh dấu WAITING_STUDENT; rồi chuyển RESOLVED
  const claimRes = await ctx.request(`/api/counselor/reports/${case1}/claim`, {
    method: 'POST',
    headers: c1.headers,
  });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.data.report.status, 'IN_PROGRESS');

  const msgWaiting = await ctx.request(`/api/counselor/reports/${case1}/messages`, {
    method: 'POST',
    headers: c1.headers,
    body: {
      content: 'Cô Hoa đã xem hồ sơ của em. Em cho cô biết nhóm đó tên gì để cô phối hợp GVCN nhé.',
      markWaitingStudent: true,
    },
  });
  assert.equal(msgWaiting.status, 201);
  assert.equal(msgWaiting.data.status, 'WAITING_STUDENT');

  const markResolved1 = await ctx.request(`/api/counselor/reports/${case1}/status`, {
    method: 'PATCH',
    headers: c1.headers,
    body: { status: 'RESOLVED', reason: 'Đã trao đổi hướng xử lý ban đầu' },
  });
  assert.equal(markResolved1.status, 200);
  assert.equal(markResolved1.data.report.status, 'RESOLVED');

  // 3. Học sinh bấm Reopen ("Mình vẫn cần hỗ trợ thêm") -> tự quay về IN_PROGRESS & ghi statusHistory
  const reopenRes = await ctx.request('/api/student/reopen', {
    method: 'POST',
    body: {
      tokenId: token1,
      pin: '2468',
      content: 'Cô ơi bạn ấy lại tiếp tục nhắn tin đe dọa em ở nick khác ạ.',
    },
  });
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.data.report.status, 'IN_PROGRESS');
  assert.ok(reopenRes.data.report.statusHistory.some((h) => h.from === 'RESOLVED' && h.to === 'IN_PROGRESS'));

  // Không thể gửi đánh giá khi ca đang IN_PROGRESS (chưa RESOLVED)
  const earlyFb = await ctx.request('/api/student/feedback', {
    method: 'POST',
    body: { tokenId: token1, pin: '2468', rating: 5 },
  });
  assert.equal(earlyFb.status, 400);
  assert.equal(earlyFb.data.code, 'FEEDBACK_NOT_ALLOWED');

  // Chuyển lại RESOLVED và học sinh gửi đánh giá 5 sao
  const markResolved2 = await ctx.request(`/api/counselor/reports/${case1}/status`, {
    method: 'PATCH',
    headers: c1.headers,
    body: { status: 'RESOLVED', reason: 'Đã xử lý triệt để vụ việc' },
  });
  assert.equal(markResolved2.status, 200);

  const fbComment1 = 'Cô Hoa lắng nghe rất nhẹ nhàng và giải quyết nhanh gọn, em cảm ơn cô!';
  const fbRes = await ctx.request('/api/student/feedback', {
    method: 'POST',
    body: {
      tokenId: token1,
      pin: '2468',
      rating: 5,
      criteria: { speed: 5, empathy: 5, helpfulness: 5 },
      comment: fbComment1,
    },
  });
  assert.equal(fbRes.status, 201);
  assert.equal(fbRes.data.sealed, true);
  assert.equal(fbRes.data.tokenShredded, true);

  // 4. Token Shredding + Sealed Vault verification ngay sau khi gửi đánh giá
  const lookupAfterSeal = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId: token1, pin: '2468' },
  });
  const fakeLookup = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId: 'SS-2222-3333-4444-5555-6666' },
  });
  assert.equal(lookupAfterSeal.status, 404);
  assert.equal(fakeLookup.status, 404);
  // Thông báo giống hệt nhau để chống dò đoán token từng tồn tại
  assert.equal(lookupAfterSeal.data.error, fakeLookup.data.error);

  // Kiểm tra raw document trong DB: tokenHash === null, pinHash === null, isSealedEvidence === true, evidenceIntegrityHash 64-hex hợp lệ
  const rawCase1 = await ctx.db._inspectRawReport(case1);
  assert.equal(rawCase1.tokenHash, null);
  assert.equal(rawCase1.pinHash, null);
  assert.equal(rawCase1.isPublicLookupRevoked, true);
  assert.equal(rawCase1.isSealedEvidence, true);
  assert.equal(rawCase1.status, 'SEALED_ARCHIVE');
  assert.match(rawCase1.evidenceIntegrityHash, /^[0-9a-f]{64}$/);

  // Kiểm tra counselor_feedbacks được lưu và comment đã mã hóa AES-256-GCM
  const rawFb1 = await ctx.db._inspectRawFeedback(case1);
  assert.equal(rawFb1.counselorUsername, 'c_hoa');
  assert.equal(rawFb1.rating, 5);
  assert.match(rawFb1.commentEncrypted, /^enc:v1:/);
  assert.ok(!rawFb1.commentEncrypted.includes('Cô Hoa'));

  // Không thể sửa trạng thái / thêm tin nhắn / ghi chú vào ca đã niêm phong -> 403 Read-Only
  const postMsgSealed = await ctx.request(`/api/counselor/reports/${case1}/messages`, {
    method: 'POST',
    headers: c1.headers,
    body: { content: 'Thử ghi đè sau khi niêm phong' },
  });
  assert.equal(postMsgSealed.status, 403);
  assert.equal(postMsgSealed.data.code, 'SEALED_EVIDENCE_READ_ONLY');

  const patchStatusSealed = await ctx.request(`/api/counselor/reports/${case1}/status`, {
    method: 'PATCH',
    headers: admin.headers,
    body: { status: 'IN_PROGRESS' },
  });
  assert.equal(patchStatusSealed.status, 403);
  assert.equal(patchStatusSealed.data.code, 'SEALED_EVIDENCE_READ_ONLY');

  // Hàng đợi triage thông thường ẩn ca đã niêm phong khỏi cả Counselor lẫn SuperAdmin
  const dashAfterSeal = await ctx.request('/api/counselor/dashboard', { headers: admin.headers });
  assert.equal(dashAfterSeal.status, 200);
  assert.equal(dashAfterSeal.data.reports.some((r) => r.caseCode === case1), false);

  // 5. Kiểm chứng Bảng Xếp hạng Bayesian Average:
  //    Tạo thêm 3 ca cho c_hoa (cùng 5★ -> 4 ca 5★) và 1 ca cho c_minh (5★)
  //    Để xác nhận Bayesian Average xếp c_hoa (4 ca 5★) CAO HƠN hoặc BẰNG và xử lý đúng ưu thế mẫu lớn
  async function createRatedCase(counselor, text, rating, comment) {
    const cr = await ctx.request('/api/reports', {
      method: 'POST',
      body: { grade_level: '11', text },
    });
    assert.equal(cr.status, 201);
    const tok = cr.data.report.tokenId;
    const cc = cr.data.report.caseCode;
    await ctx.request(`/api/counselor/reports/${cc}/claim`, {
      method: 'POST',
      headers: counselor.headers,
    });
    await ctx.request(`/api/counselor/reports/${cc}/status`, {
      method: 'PATCH',
      headers: counselor.headers,
      body: { status: 'RESOLVED' },
    });
    const fb = await ctx.request('/api/student/feedback', {
      method: 'POST',
      body: { tokenId: tok, rating, comment },
    });
    assert.equal(fb.status, 201);
    return cc;
  }

  await createRatedCase(c1, 'Bạn A bị nói xấu trên TikTok confession trường.', 5, 'Rất tận tâm');
  await createRatedCase(c1, 'Tài khoản giả mạo nhắn tin dọa tung điểm thi giả.', 5, 'Hỗ trợ kịp thời');
  await createRatedCase(c2, 'Bị đe dọa trên nhóm Zalo lớp chiều nay.', 5, 'Góp ý riêng cho thầy Minh');

  const lbAdmin = await ctx.request('/api/admin/leaderboard?timeframe=all', {
    headers: admin.headers,
  });
  assert.equal(lbAdmin.status, 200);
  const hoaRow = lbAdmin.data.leaderboard.find((r) => r.username === 'c_hoa');
  const minhRow = lbAdmin.data.leaderboard.find((r) => r.username === 'c_minh');
  assert.ok(hoaRow && minhRow);
  assert.equal(hoaRow.feedbackCount, 3);
  assert.equal(minhRow.feedbackCount, 1);
  // Với Bayesian prior (m=5, C < 5), c_hoa (3 đánh giá 5★) phải có bayesianScore CAO HƠN c_minh (1 đánh giá 5★)
  assert.ok(
    hoaRow.bayesianScore > minhRow.bayesianScore,
    `Expected hoa (${hoaRow.bayesianScore}) > minh (${minhRow.bayesianScore})`
  );
  assert.ok(hoaRow.rank < minhRow.rank);
  // SUPER_ADMIN xem được góp ý của cả Cô Hoa và Thầy Minh
  assert.ok(lbAdmin.data.recentFeedbacks.some((f) => f.counselorUsername === 'c_hoa'));
  assert.ok(lbAdmin.data.recentFeedbacks.some((f) => f.counselorUsername === 'c_minh'));

  // COUNSELOR xem Leaderboard chỉ thấy góp ý dành cho chính mình (c_minh không thấy comment của c_hoa)
  const lbMinh = await ctx.request('/api/admin/leaderboard?timeframe=all', {
    headers: c2.headers,
  });
  assert.equal(lbMinh.status, 200);
  assert.ok(lbMinh.data.recentFeedbacks.every((f) => f.counselorUsername === 'c_minh'));
  assert.equal(
    lbMinh.data.recentFeedbacks.some((f) => String(f.comment).includes('Cô Hoa')),
    false
  );

  // 6. Break-Glass Protocol trên Evidence Vault:
  //    COUNSELOR cố truy cập -> 403 Forbidden
  const vaultForbiddenList = await ctx.request('/api/admin/vault', { headers: c1.headers });
  assert.equal(vaultForbiddenList.status, 403);
  const vaultForbiddenUnseal = await ctx.request(`/api/admin/vault/${case1}/unseal`, {
    method: 'POST',
    headers: c1.headers,
    body: { password: 'CounselorHoa@2026!_New1!', reason: 'Kiểm tra mở niêm phong trái phép' },
  });
  assert.equal(vaultForbiddenUnseal.status, 403);

  // SUPER_ADMIN truy cập kho
  const vaultList = await ctx.request('/api/admin/vault', { headers: admin.headers });
  assert.equal(vaultList.status, 200);
  assert.ok(vaultList.data.cases.some((c) => c.caseCode === case1));

  // SUPER_ADMIN nhập sai mật khẩu -> 401
  const wrongPwUnseal = await ctx.request(`/api/admin/vault/${case1}/unseal`, {
    method: 'POST',
    headers: admin.headers,
    body: { password: 'WrongPassword@123', reason: 'Xác minh hồ sơ phục vụ báo cáo hiệu trưởng' },
  });
  assert.equal(wrongPwUnseal.status, 401);

  // SUPER_ADMIN nhập lý do < 15 ký tự -> 400
  const shortReasonUnseal = await ctx.request(`/api/admin/vault/${case1}/unseal`, {
    method: 'POST',
    headers: admin.headers,
    body: { password: 'SuperAdmin@2026!', reason: 'Quá ngắn' },
  });
  assert.equal(shortReasonUnseal.status, 400);

  // SUPER_ADMIN nhập đúng mật khẩu + lý do >= 15 ký tự -> mở xem được, xác minh nguyên vẹn 100% + có UNSEAL_EVIDENCE_VIEW trong audit_logs
  const validUnseal = await ctx.request(`/api/admin/vault/${case1}/unseal`, {
    method: 'POST',
    headers: admin.headers,
    body: {
      password: 'SuperAdmin@2026!',
      reason: 'Phối hợp Ban Giám hiệu xác minh bằng chứng vụ việc khẩn cấp.',
    },
  });
  assert.equal(validUnseal.status, 200);
  assert.equal(validUnseal.data.integrity.valid, true);
  assert.equal(validUnseal.data.integrity.tamperDetected, false);
  assert.equal(validUnseal.data.integrity.badgeLabel, 'Bằng chứng nguyên vẹn 100%');
  assert.ok(validUnseal.data.messages.length >= 2);

  const auditRes = await ctx.request(
    `/api/admin/audit-logs?action=UNSEAL_EVIDENCE_VIEW&targetCaseCode=${case1}`,
    { headers: admin.headers }
  );
  assert.equal(auditRes.status, 200);
  assert.equal(auditRes.data.logs.length, 1);
  assert.equal(auditRes.data.logs[0].action, 'UNSEAL_EVIDENCE_VIEW');
  assert.equal(auditRes.data.logs[0].targetCaseCode, case1);

  // Giả lập can thiệp dữ liệu trái phép trong DB -> verify phát hiện tamper!
  await ctx.db._mutateRawReportForTest(case1, (doc) => {
    doc.evidenceIntegrityHash = 'f'.repeat(64);
  });
  const tamperedUnseal = await ctx.request(`/api/admin/vault/${case1}/unseal`, {
    method: 'POST',
    headers: admin.headers,
    body: {
      password: 'SuperAdmin@2026!',
      reason: 'Kiểm tra tính toàn vẹn dữ liệu trong kho lưu trữ sau sự cố.',
    },
  });
  assert.equal(tamperedUnseal.status, 200);
  assert.equal(tamperedUnseal.data.integrity.valid, false);
  assert.equal(tamperedUnseal.data.integrity.tamperDetected, true);
});

test('Phase 3 Delete & Moderation: Student self-delete shreds token, Counselor propose-delete vs SuperAdmin soft-delete', async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());

  const admin = await ctx.loginAs('admin', 'SuperAdmin@2026!');
  const cRes = await ctx.request('/api/admin/users', {
    method: 'POST',
    headers: admin.headers,
    body: {
      username: 'c_lan',
      fullName: 'Cô Lan - Tư vấn',
      password: 'CounselorLan@2026!',
      role: 'COUNSELOR',
    },
  });
  assert.equal(cRes.status, 201);
  const cInit = await ctx.loginAs('c_lan', 'CounselorLan@2026!');
  const cChg = await ctx.request('/api/auth/change-password', {
    method: 'POST',
    headers: cInit.headers,
    body: { newPassword: 'CounselorLan@2026!_New' },
  });
  const counselorHeaders = { authorization: `Bearer ${cChg.data.token}` };

  // A. Học sinh chủ động bấm Xóa báo cáo & Hủy mã tra cứu
  const rStudent = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: '12',
      text: 'Bạn kia đã xin lỗi em, giờ em muốn xóa dấu vết tra cứu khỏi thiết bị gia đình.',
    },
  });
  assert.equal(rStudent.status, 201);
  const sTok = rStudent.data.report.tokenId;
  const sCase = rStudent.data.report.caseCode;

  const delMissingConfirm = await ctx.request('/api/student/delete', {
    method: 'POST',
    body: { tokenId: sTok, confirm: false },
  });
  assert.equal(delMissingConfirm.status, 400);

  const delOk = await ctx.request('/api/student/delete', {
    method: 'POST',
    body: {
      tokenId: sTok,
      confirm: true,
      reason: 'Em muốn hủy mã tra cứu để đảm bảo an toàn trên máy dùng chung.',
    },
  });
  assert.equal(delOk.status, 200);
  assert.equal(delOk.data.deleted, true);
  assert.equal(delOk.data.sealed, true);
  assert.equal(delOk.data.tokenShredded, true);

  // Token cũ tra cứu lại phải bị 404
  const sLookupAfter = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId: sTok },
  });
  assert.equal(sLookupAfter.status, 404);

  const rawStudentDel = await ctx.db._inspectRawReport(sCase);
  assert.equal(rawStudentDel.tokenHash, null);
  assert.equal(rawStudentDel.status, 'DELETED');
  assert.equal(rawStudentDel.isSealedEvidence, true);
  assert.equal(rawStudentDel.sealedReason, 'STUDENT_DELETED');

  // B. Phân quyền xóa Admin: COUNSELOR chỉ được propose-delete, bị chặn 403 nếu DELETE trực tiếp; SUPER_ADMIN xóa mềm OK
  const rSpam = await ctx.request('/api/reports', {
    method: 'POST',
    body: {
      grade_level: 'ANONYMOUS',
      text: 'Nội dung trêu đùa gửi nhầm nhiều dòng từ bạn cùng phòng ký túc xá.',
    },
  });
  assert.equal(rSpam.status, 201);
  const spamTok = rSpam.data.report.tokenId;
  const spamCase = rSpam.data.report.caseCode;

  const counselorDirectDelete = await ctx.request(`/api/counselor/reports/${spamCase}`, {
    method: 'DELETE',
    headers: counselorHeaders,
    body: { reason: 'Nghi ngờ spam' },
  });
  assert.equal(counselorDirectDelete.status, 403);

  const counselorPropose = await ctx.request(`/api/counselor/reports/${spamCase}/propose-delete`, {
    method: 'POST',
    headers: counselorHeaders,
    body: { reason: 'Đề xuất Tổ trưởng xóa vì báo cáo giả mạo trêu chọc.' },
  });
  assert.equal(counselorPropose.status, 200);
  assert.equal(counselorPropose.data.report.deleteProposed, true);
  assert.equal(counselorPropose.data.report.deleteProposedBy, 'c_lan');

  const superAdminDelete = await ctx.request(`/api/counselor/reports/${spamCase}`, {
    method: 'DELETE',
    headers: admin.headers,
    body: { reason: 'Duyệt đề xuất xóa mềm hồ sơ tin báo giả.' },
  });
  assert.equal(superAdminDelete.status, 200);
  assert.equal(superAdminDelete.data.deleted, true);
  assert.equal(superAdminDelete.data.sealed, true);

  // Kiểm tra cả 2 hồ sơ đều không xuất hiện ở hàng đợi triage và token đều bị shred
  const dashRes = await ctx.request('/api/counselor/dashboard', { headers: admin.headers });
  assert.equal(dashRes.status, 200);
  assert.equal(dashRes.data.reports.length, 0);

  const spamLookupAfter = await ctx.request('/api/student/lookup', {
    method: 'POST',
    body: { tokenId: spamTok },
  });
  assert.equal(spamLookupAfter.status, 404);
});
