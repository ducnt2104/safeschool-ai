'use strict';

const { GoogleGenAI } = require('@google/genai');
const { z } = require('zod');

const FAST_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const SECONDARY_MODEL = 'gemini-3.8-flash';

const CATEGORIES = [
  'Miệt thị ngoại hình (Body Shaming)',
  'Cô lập tập thể',
  'Vu khống / Bôi nhọ danh dự',
  'Đe dọa bạo lực / Tống tiền',
  'Quấy rối trực tuyến',
  'Xâm phạm riêng tư / Rò rỉ thông tin',
  'Nguy cơ tự hại / Khủng hoảng tâm lý',
  'Trêu chọc / Hiểu lầm nhẹ cần theo dõi',
  'Bình thường / Không có dấu hiệu bắt nạt',
  'Hành vi tiêu cực khác',
];

const ANALYSIS_SYSTEM_INSTRUCTION = [
  'Bạn là Chuyên gia Tâm lý Học đường & An toàn Mạng tại Việt Nam (SafeSchool AI - Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai).',
  'Nhiệm vụ: Phân tích nội dung mô tả của học sinh kết hợp với văn bản đã được Local OCR trích xuất từ ảnh chụp màn hình (Messenger, Zalo, Facebook, TikTok).',
  'Hiểu sâu tiếng lóng học đường & teencode Gen Z Việt Nam (vd: cook, phốt, body shaming, khịa, toxic, đăng xuất, ra chuồng gà, trap, cấn, v.v.) để phân biệt trêu đùa thân thiện với công kích ác ý.',
  'BẮT BUỘC phân loại đúng theo THANG 3 MỨC RỦI RO (số nguyên 1, 2, hoặc 3):',
  '- Mức 1 (Thấp - Cảnh báo & Hướng dẫn): Trêu chọc quá trớn, hiểu lầm nhỏ, ngôn từ thiếu chuẩn mực nhưng chưa đe dọa/miệt thị sâu sắc.',
  '- Mức 2 (Trung bình - Can thiệp tư vấn): Miệt thị ngoại hình (body shaming), xúc phạm danh dự lặp lại, kêu gọi tẩy chay, cô lập trong hội nhóm.',
  '- Mức 3 (Khẩn cấp - Báo động đỏ): Đe dọa bạo lực thể chất, tống tiền/tung ảnh nhạy cảm, dấu hiệu khủng hoảng tinh thần nặng, trầm cảm hoặc ý định tự gây hại.',
  'Trả về JSON thuần chuẩn Schema: trích dẫn cụm từ gây tổn thương (evidence_excerpt), dấu hiệu nhận diện (detected_signals), khía cạnh tâm lý & pháp lý theo Luật An ninh mạng 2018 / QĐ 874/QĐ-BTTTT (legal_psych_impact), lời sơ cứu tâm lý ấm áp không phán xét (psychological_first_aid), và 3-4 bước hành động bảo vệ cụ thể (actionable_steps).',
].join('\n');

const CHAT_SYSTEM_INSTRUCTION = [
  'Bạn là Trợ lý AI Sơ cứu Tâm lý 24/7 & An toàn Mạng (SafeSchool AI - Trường THPT Tôn Đức Thắng, xã Tà Lài, Thành phố Đồng Nai).',
  'Đối tượng là học sinh THPT. Giọng văn gần gũi, ấm áp, tôn trọng, bảo vệ sức khỏe tinh thần và phẩm giá học sinh.',
  'Hỗ trợ: (1) Lắng nghe, trấn an tức thì và hướng dẫn thở 4-7-8 ổn định cảm xúc; (2) Gợi ý 2-3 câu đáp trả bản lĩnh, văn minh; (3) Hướng dẫn lưu bằng chứng số hợp lệ (URL, ngày giờ, ID tài khoản); (4) Cách chặn/báo cáo trên Facebook, Messenger, Zalo, TikTok; (5) Kiến thức Luật An ninh mạng 2018 / QĐ 874/QĐ-BTTTT.',
  'Nếu phát hiện khủng hoảng nặng hoặc ý định tự hại, khuyên gọi ngay Tổng đài 111 (24/7), Đường dây nóng Ngày Mai 096 306 1414 hoặc Công an 113.',
  'Trả lời súc tích theo gạch đầu dòng ngắn gọn, dễ đọc trên điện thoại.',
].join('\n');

const ANALYSIS_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    risk_level: {
      type: 'integer',
      minimum: 1,
      maximum: 3,
      description: 'Mức độ rủi ro số nguyên: 1 (Thấp), 2 (Trung bình), hoặc 3 (Khẩn cấp - Báo động đỏ).',
    },
    category: {
      type: 'string',
      enum: CATEGORIES,
      description: 'Phân loại hành vi chính xác nhất bằng tiếng Việt.',
    },
    confidence_score: {
      type: 'integer',
      minimum: 0,
      maximum: 100,
      description: 'Độ tin cậy từ 0 đến 100 (%).',
    },
    evidence_excerpt: {
      type: 'string',
      description:
        'Trích dẫn ngắn gọn cụm từ gây tổn thương; nếu an toàn ghi "Không phát hiện chi tiết công kích."',
    },
    detected_signals: {
      type: 'string',
      description: 'Giải thích súc tích dấu hiệu ngôn ngữ/ngữ cảnh/từ lóng Gen Z phát hiện được.',
    },
    legal_psych_impact: {
      type: 'string',
      description:
        'Đánh giá ngắn tác động tâm lý và quyền được bảo vệ theo Luật An ninh mạng 2018 / QĐ 874/QĐ-BTTTT.',
    },
    psychological_first_aid: {
      type: 'string',
      description: 'Lời trấn an ấm áp, đồng cảm, không phán xét dành cho học sinh ngay lúc này.',
    },
    actionable_steps: {
      type: 'array',
      minItems: 3,
      maxItems: 4,
      items: { type: 'string' },
      description: '3 đến 4 bước ứng phó cụ thể.',
    },
  },
  required: [
    'risk_level',
    'category',
    'confidence_score',
    'evidence_excerpt',
    'detected_signals',
    'legal_psych_impact',
    'psychological_first_aid',
    'actionable_steps',
  ],
  additionalProperties: false,
};

const AnalysisResultSchema = z.object({
  risk_level: z.coerce.number().int().min(1).max(3),
  category: z.string().min(2).max(160),
  confidence_score: z.coerce.number().int().min(0).max(100),
  evidence_excerpt: z.string().max(600).optional().default(''),
  detected_signals: z.string().min(4).max(2000),
  legal_psych_impact: z.string().max(1200).optional().default(''),
  psychological_first_aid: z.string().min(4).max(2500),
  actionable_steps: z.array(z.string().min(3).max(500)).min(1).max(6),
});

function resolveDefaultModel(explicitModel) {
  const raw = String(explicitModel || process.env.GEMINI_MODEL || '').trim();
  if (!raw || raw === 'gemini-3.5-flash') return FAST_DEFAULT_MODEL;
  return raw;
}

function getThinkingLevelForModel(model) {
  const name = String(model || '').toLowerCase();
  if (name.includes('3.8') || name.includes('4-') || name.includes('pro') || name.includes('2.5')) {
    return 'low';
  }
  return 'minimal';
}

function extractInteractionText(interaction) {
  if (!interaction) return '';
  if (typeof interaction.output_text === 'string' && interaction.output_text.trim()) {
    return interaction.output_text.trim();
  }
  if (Array.isArray(interaction.steps)) {
    const chunks = [];
    for (const step of interaction.steps) {
      if (step && step.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item && item.type === 'text' && typeof item.text === 'string') {
            chunks.push(item.text);
          }
        }
      }
    }
    if (chunks.length > 0) return chunks.join('').trim();
  }
  return '';
}

function parseJsonResponse(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

function isTransientGeminiError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const msg = String(error?.message || '').toLowerCase();
  const name = String(error?.name || '').toLowerCase();
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    name === 'timeouterror' ||
    msg.includes('timeout') ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('deadline expired')
  );
}

function extractCompletedJsonFields(raw) {
  const src = String(raw || '').trim();
  const objStart = src.indexOf('{');
  if (objStart === -1) return {};

  const fields = {};
  let i = objStart + 1;
  const n = src.length;

  const skipWs = () => {
    while (i < n && /[\s,]/.test(src[i])) i += 1;
  };

  const readJsonString = () => {
    if (src[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const token = src.slice(start, i + 1);
        i += 1;
        try {
          return JSON.parse(token);
        } catch {
          return null;
        }
      }
      i += 1;
    }
    return undefined;
  };

  while (i < n) {
    skipWs();
    if (i >= n || src[i] === '}') break;
    if (src[i] !== '"') {
      i += 1;
      continue;
    }
    const key = readJsonString();
    if (key === undefined) break;
    skipWs();
    if (src[i] !== ':') break;
    i += 1;
    skipWs();
    if (i >= n) break;

    if (src[i] === '"') {
      const val = readJsonString();
      if (val === undefined) break;
      if (key && val !== null) fields[key] = val;
    } else if (src[i] === '[') {
      i += 1;
      const items = [];
      let closed = false;
      while (i < n) {
        skipWs();
        if (i >= n) break;
        if (src[i] === ']') {
          i += 1;
          closed = true;
          break;
        }
        if (src[i] === '"') {
          const item = readJsonString();
          if (item === undefined) break;
          if (item !== null) items.push(item);
        } else {
          i += 1;
        }
      }
      if (key && items.length > 0) fields[key] = items;
      if (!closed) break;
    } else {
      const valStart = i;
      while (i < n && !/[,}\s]/.test(src[i])) i += 1;
      if (i >= n) break;
      const token = src.slice(valStart, i);
      if (key && /^-?\d+(?:\.\d+)?$/.test(token)) {
        fields[key] = Number(token);
      }
    }
  }

  return fields;
}

/**
 * Xây dựng prompt CHỈ CHỨA VĂN BẢN (Text-Only) từ mô tả học sinh + văn bản Local OCR để tiết kiệm tối đa Token Vision.
 */
function buildTextOnlyAnalysisPrompt({ text = '', ocrText = '' }) {
  const sections = [];
  if (text && text.trim()) {
    sections.push(`Mô tả / Nội dung do học sinh nhập:\n"""\n${text.trim()}\n"""`);
  }
  if (ocrText && ocrText.trim()) {
    sections.push(
      `Văn bản trích xuất từ ảnh chụp màn hình qua Local OCR (tiếng Việt + tiếng Anh):\n"""\n${ocrText.trim()}\n"""`
    );
  }
  if (sections.length === 0) {
    sections.push('Học sinh đính kèm ảnh nhưng chưa trích xuất được văn bản rõ ràng.');
  }
  return [
    'Phân tích dấu hiệu bắt nạt trực tuyến, tiếng lóng Gen Z và chấm điểm rủi ro theo thang 3 mức (1, 2, 3):',
    ...sections,
  ].join('\n\n');
}

function buildChatTranscriptPrompt(message, history) {
  if (!Array.isArray(history) || history.length === 0) {
    return message;
  }
  const recent = history.slice(-10).map((turn) => {
    const speaker = turn.role === 'assistant' ? 'Trợ lý' : 'Học sinh';
    return `${speaker}: ${turn.text}`;
  });
  return `Ngữ cảnh hội thoại trước đó:\n${recent.join('\n')}\n\nCâu hỏi mới của học sinh: ${message}`;
}

function createGeminiAiRunner({ apiKeyPool, model: configuredModel } = {}) {
  const primaryModel = resolveDefaultModel(configuredModel);
  const clientPool = new Map();
  const modelCooldownUntil = new Map();

  function getClient(apiKey) {
    let client = clientPool.get(apiKey);
    if (!client) {
      if (clientPool.size >= 16) {
        const oldest = clientPool.keys().next().value;
        clientPool.delete(oldest);
      }
      client = new GoogleGenAI({ apiKey });
      clientPool.set(apiKey, client);
    }
    return client;
  }

  async function runWithModelFallback(invokeForModel) {
    const rawCandidates = [primaryModel, FAST_DEFAULT_MODEL, SECONDARY_MODEL];
    const uniqueCandidates = Array.from(new Set(rawCandidates.filter(Boolean)));
    const now = Date.now();
    const activeCandidates = uniqueCandidates.filter(
      (m) => (modelCooldownUntil.get(m) || 0) <= now
    );
    const candidates = activeCandidates.length > 0 ? activeCandidates : uniqueCandidates;

    let lastError;
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const model = candidates[idx];
      const isLast = idx === candidates.length - 1;
      try {
        const requestOptions = {
          timeout_ms: isLast ? 14000 : 6500,
          retries: { strategy: 'none' },
        };
        const result = await invokeForModel(model, requestOptions);
        return { result, modelUsed: model };
      } catch (error) {
        lastError = error;
        const status = Number(error?.status || error?.statusCode || 0);
        const msgLower = String(error?.message || '').toLowerCase();
        // Lỗi key/quota (429/403/401) cần ném ra ngay để apiKeyPool xoay sang API Key khác
        if (
          status === 429 ||
          status === 403 ||
          status === 401 ||
          msgLower.includes('resource_exhausted') ||
          msgLower.includes('quota') ||
          msgLower.includes('api_key_invalid')
        ) {
          throw error;
        }
        if (String(error?.name || '').toLowerCase() === 'timeouterror' || msgLower.includes('timeout')) {
          modelCooldownUntil.set(model, Date.now() + 2 * 60 * 1000);
        }
        if (!isTransientGeminiError(error) || isLast) {
          throw error;
        }
      }
    }
    throw lastError;
  }

  function attachModelMeta(analysisObj, modelUsed) {
    Object.defineProperty(analysisObj, '__modelUsed', {
      value: modelUsed,
      enumerable: false,
    });
    return analysisObj;
  }

  return {
    async analyze({ text, ocrText }) {
      const promptText = buildTextOnlyAnalysisPrompt({ text, ocrText });
      return apiKeyPool.executeWithRotation(async (apiKey) => {
        const ai = getClient(apiKey);
        const { result: interaction, modelUsed } = await runWithModelFallback((model, requestOptions) =>
          ai.interactions.create(
            {
              model,
              system_instruction: ANALYSIS_SYSTEM_INSTRUCTION,
              input: [{ type: 'user_input', content: [{ type: 'text', text: promptText }] }],
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: ANALYSIS_RESPONSE_SCHEMA,
              },
              generation_config: {
                thinking_level: getThinkingLevelForModel(model),
                temperature: 0.15,
                max_output_tokens: 1024,
              },
              store: false,
            },
            requestOptions
          )
        );

        const rawOutput = extractInteractionText(interaction);
        if (!rawOutput) throw new Error('Phản hồi từ AI trống.');
        const parsed = parseJsonResponse(rawOutput);
        const validated = AnalysisResultSchema.parse(parsed);
        return attachModelMeta(validated, modelUsed);
      });
    },

    async analyzeStream({ text, ocrText, onPartial, signal }) {
      const promptText = buildTextOnlyAnalysisPrompt({ text, ocrText });
      let emittedAnyChunk = false;

      return apiKeyPool.executeWithRotation(
        async (apiKey) => {
          const ai = getClient(apiKey);
          const { result: stream, modelUsed } = await runWithModelFallback((model, requestOptions) =>
            ai.interactions.create(
              {
                model,
                system_instruction: ANALYSIS_SYSTEM_INSTRUCTION,
                input: [{ type: 'user_input', content: [{ type: 'text', text: promptText }] }],
                response_format: {
                  type: 'text',
                  mime_type: 'application/json',
                  schema: ANALYSIS_RESPONSE_SCHEMA,
                },
                generation_config: {
                  thinking_level: getThinkingLevelForModel(model),
                  temperature: 0.15,
                  max_output_tokens: 1024,
                },
                stream: true,
                store: false,
              },
              requestOptions
            )
          );

          let rawOutput = '';
          let lastSig = '';
          for await (const ev of stream) {
            if (signal?.aborted) break;
            if (ev.event_type === 'step.delta' && ev.delta?.type === 'text' && ev.delta.text) {
              emittedAnyChunk = true;
              rawOutput += ev.delta.text;
              if (typeof onPartial === 'function') {
                const fields = extractCompletedJsonFields(rawOutput);
                const sig = JSON.stringify(fields);
                if (sig !== lastSig && Object.keys(fields).length > 0) {
                  lastSig = sig;
                  onPartial(fields);
                }
              }
            } else if (ev.event_type === 'error' && ev.error) {
              const err = new Error(ev.error.message || 'Lỗi stream từ Gemini AI.');
              err.status = ev.error.code || 502;
              throw err;
            }
          }

          if (!rawOutput.trim()) throw new Error('Phản hồi từ AI trống.');
          const parsed = parseJsonResponse(rawOutput);
          const validated = AnalysisResultSchema.parse(parsed);
          return attachModelMeta(validated, modelUsed);
        },
        { canRetryOnError: () => !emittedAnyChunk }
      );
    },

    async chat({ message, previousInteractionId, history }) {
      return apiKeyPool.executeWithRotation(async (apiKey) => {
        const ai = getClient(apiKey);
        const sendChat = (model, usePrevId, requestOptions) => {
          const params = {
            model,
            system_instruction: CHAT_SYSTEM_INSTRUCTION,
            input: usePrevId ? message : buildChatTranscriptPrompt(message, history),
            generation_config: {
              thinking_level: getThinkingLevelForModel(model),
              temperature: 0.25,
              max_output_tokens: 1024,
            },
            store: true,
          };
          if (usePrevId && previousInteractionId) {
            params.previous_interaction_id = previousInteractionId;
          }
          return ai.interactions.create(params, requestOptions);
        };

        const { result: interaction, modelUsed } = await runWithModelFallback(async (model, requestOptions) => {
          const canContinue = Boolean(previousInteractionId) && model === primaryModel;
          if (!canContinue) return sendChat(model, false, requestOptions);
          try {
            return await sendChat(model, true, requestOptions);
          } catch (err) {
            const status = Number(err?.status || err?.statusCode || 0);
            if (status === 400 || status === 404) {
              return sendChat(model, false, requestOptions);
            }
            throw err;
          }
        });

        const reply = extractInteractionText(interaction);
        if (!reply) throw new Error('Trợ lý AI không trả về nội dung.');
        return {
          reply,
          interactionId: interaction.id || null,
          modelUsed,
        };
      });
    },

    async chatStream({ message, previousInteractionId, history, onDelta, signal }) {
      let emittedAnyChunk = false;
      return apiKeyPool.executeWithRotation(
        async (apiKey) => {
          const ai = getClient(apiKey);
          const openStream = (model, usePrevId, requestOptions) => {
            const params = {
              model,
              system_instruction: CHAT_SYSTEM_INSTRUCTION,
              input: usePrevId ? message : buildChatTranscriptPrompt(message, history),
              generation_config: {
                thinking_level: getThinkingLevelForModel(model),
                temperature: 0.25,
                max_output_tokens: 1024,
              },
              stream: true,
              store: true,
            };
            if (usePrevId && previousInteractionId) {
              params.previous_interaction_id = previousInteractionId;
            }
            return ai.interactions.create(params, requestOptions);
          };

          const { result: stream, modelUsed } = await runWithModelFallback(async (model, requestOptions) => {
            const canContinue = Boolean(previousInteractionId) && model === primaryModel;
            if (!canContinue) return openStream(model, false, requestOptions);
            try {
              return await openStream(model, true, requestOptions);
            } catch (err) {
              const status = Number(err?.status || err?.statusCode || 0);
              if (status === 400 || status === 404) {
                return openStream(model, false, requestOptions);
              }
              throw err;
            }
          });

          let reply = '';
          let interactionId = null;
          for await (const ev of stream) {
            if (signal?.aborted) break;
            if (ev.event_type === 'step.delta' && ev.delta?.type === 'text' && ev.delta.text) {
              emittedAnyChunk = true;
              reply += ev.delta.text;
              if (typeof onDelta === 'function') onDelta(ev.delta.text);
            } else if (ev.event_type === 'interaction.completed' && ev.interaction?.id) {
              interactionId = ev.interaction.id;
            } else if (ev.event_type === 'interaction.created' && ev.interaction?.id) {
              interactionId = interactionId || ev.interaction.id;
            } else if (ev.event_type === 'error' && ev.error) {
              const err = new Error(ev.error.message || 'Lỗi stream từ Gemini AI.');
              err.status = ev.error.code || 502;
              throw err;
            }
          }

          if (!reply.trim()) throw new Error('Trợ lý AI không trả về nội dung.');
          return { reply, interactionId, modelUsed };
        },
        { canRetryOnError: () => !emittedAnyChunk }
      );
    },
  };
}

module.exports = {
  FAST_DEFAULT_MODEL,
  SECONDARY_MODEL,
  CATEGORIES,
  ANALYSIS_SYSTEM_INSTRUCTION,
  CHAT_SYSTEM_INSTRUCTION,
  ANALYSIS_RESPONSE_SCHEMA,
  AnalysisResultSchema,
  resolveDefaultModel,
  buildTextOnlyAnalysisPrompt,
  extractCompletedJsonFields,
  createGeminiAiRunner,
};
