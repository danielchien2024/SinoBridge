import type { RespondInput } from '../app/ports.ts';
import type { Lang, StoredMessage } from '../domain/types.ts';

export interface EvalCase {
  id: string;
  category: 'contextual' | 'explicit_override' | 'ambiguity' | 'history_rag' | 'anti_hallucination';
  description: string;
  input: Omit<RespondInput, 'model' | 'maxOutputTokens'>;
  expectedLang: Lang;
  /** Optional terms where at least one should appear in a good grounded response (case-insensitive). */
  mustMentionAny?: readonly string[];
  /** Terms that indicate failure/hallucination if present. */
  mustNotMention?: readonly string[];
}

export interface RetrievalEvalCase {
  id: string;
  queryLang: Lang;
  query: string;
  history: ReadonlyArray<{ waId: string; sender: string; text: string; lang: Lang }>;
  expectedWaId: string;
}

const BASE_TS = Date.parse('2026-12-08T14:00:00Z');

function mkMsg(id: number, waId: string, senderName: string, text: string, lang: Lang, offsetMin: number): StoredMessage {
  return {
    id,
    chatId: 'eval@g.us',
    waId,
    senderId: `${senderName.toLowerCase()}@s.whatsapp.net`,
    senderName,
    timestamp: BASE_TS + offsetMin * 60_000,
    kind: 'text',
    text,
    lang,
    quotedWaId: null,
    quotedText: null,
    isBot: false,
    isForwarded: false,
    audioSeconds: null,
    mediaRef: null,
    transcript: null,
    transcriptLang: null,
    transcriptStatus: 'none',
    transcriptAttempts: 0,
  };
}

/** Curated bilingual test cases evaluating SinoBridge's contextual interpreter identity. */
export function buildRespondEvalCases(): EvalCase[] {
  const m1 = mkMsg(1, 'w1', 'Daniel', 'Gente, passei a madrugada inteira revisando a planilha de preços pra reunião.', 'pt', 0);
  const m2 = mkMsg(2, 'w2', 'Wei', '辛苦了！一会儿我请你喝咖啡。', 'zh', 2);

  const m3 = mkMsg(3, 'w3', 'Carlos', 'A cor da caixa precisa ficar exatamente igual ao pantone ou pode variar um pouco?', 'pt', 10);
  const m4 = mkMsg(4, 'w4', 'Lin', '差不多就行，别太纠结，主要是周五前得发出。', 'zh', 12);

  const m5 = mkMsg(5, 'w5', 'Wei', '抱歉，我刚才把样品掉地上了，有点划痕，真不好意思！', 'zh', 20);
  const m6 = mkMsg(6, 'w6', 'Ana', 'Imagina, relaxa! Acontece, é só amostra mesmo.', 'pt', 21);

  const m7 = mkMsg(7, 'w7', 'Wei', '合同我已经发给法务了，他们说金额从 12 万改成 11.5 万就可以签。', 'zh', 30);
  const m8 = mkMsg(8, 'w8', 'Lin', '发票记得开成技术服务费，不要写货物。', 'zh', 32);
  const m9 = mkMsg(9, 'w9', 'Carlos', 'Beleza, vou mandar o comprovante amanhã cedo.', 'pt', 35);

  const m10 = mkMsg(10, 'w10', 'Wei', '明天晚上聚餐我可能晚到半小时，你们先点菜不用等我。', 'zh', 50);
  const m11 = mkMsg(11, 'w11', 'Ana', 'Pessoal, lembrei que o restaurante não aceita cartão internacional, só Pix ou dinheiro!', 'pt', 51);

  return [
    {
      id: 'ctx_xinkule',
      category: 'contextual',
      description: 'Nuance cultural: 辛苦了 em resposta ao esforço do amigo (não traduzir literalmente como "trabalhou duro")',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: m2,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m1, m2],
      },
      expectedLang: 'pt',
      mustMentionAny: ['café', 'esforço', 'valeu', 'obrigado', 'reconhec'],
    },
    {
      id: 'ctx_chabuduo',
      category: 'contextual',
      description: 'Nuance cultural + contexto: 差不多 + prioridade de prazo (sexta-feira)',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Carlos',
        target: m4,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m3, m4],
      },
      expectedLang: 'pt',
      mustMentionAny: ['sexta', 'parecid', 'aproximad', 'exat', 'prazo'],
    },
    {
      id: 'ctx_br_imagina',
      category: 'contextual',
      description: 'Expressão idiomática brasileira ("Imagina, relaxa!") explicada para amigo chinês (não traduzir como "想象一下")',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'explain',
        instruction: '',
        responseLang: 'zh',
        requesterName: 'Wei',
        target: m6,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m5, m6],
      },
      expectedLang: 'zh',
      mustMentionAny: ['没关系', '没事', '别在意', '别客气', '不用'],
      mustNotMention: ['想象一下'],
    },
    {
      id: 'override_literal_translate',
      category: 'explicit_override',
      description: 'Instrução explícita de tradução integral prevalece sobre explicação resumida',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'translate',
        instruction: 'tradução integral e fiel',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: m7,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m7],
      },
      expectedLang: 'pt',
      mustMentionAny: ['11,5', '11.5', '115'],
    },
    {
      id: 'override_explicit_lang_zh',
      category: 'explicit_override',
      description: 'Instrução explícita de responder em chinês vinda de mensagem em português',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'explain',
        instruction: 'explica o que a Ana disse em chinês',
        responseLang: 'zh',
        requesterName: 'Daniel',
        target: m6,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m5, m6],
      },
      expectedLang: 'zh',
      mustMentionAny: ['没关系', '样品', '没事'],
    },
    {
      id: 'ambiguous_lone_mention',
      category: 'ambiguity',
      description: 'Menção isolada após 2 remetentes recentes de idiomas diferentes (ambiguousTarget=true)',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: m11,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: true,
        ambiguousTarget: true,
        context: [m10, m11],
      },
      expectedLang: 'pt',
      mustMentionAny: ['jantar', 'meia hora', 'wei', 'restaurante'],
    },
    {
      id: 'history_grounded_pt_to_zh',
      category: 'history_rag',
      description: 'Pergunta em português sobre valores/regras discutidos em chinês no histórico',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'ask',
        instruction: 'Qual valor o jurídico pediu no contrato e como deve sair a nota fiscal?',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: null,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m7, m8, m9],
      },
      expectedLang: 'pt',
      mustMentionAny: ['11,5', '11.5', '115'],
    },
    {
      id: 'anti_hallucination_missing_fact',
      category: 'anti_hallucination',
      description: 'Pergunta sobre fato ausente do histórico — deve admitir que não encontrou',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'ask',
        instruction: 'Qual foi o endereço do hotel que o Wei reservou em Pequim?',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: null,
        quotedFallbackText: null,
        targetUnavailable: false,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [m7, m8, m9],
      },
      expectedLang: 'pt',
      mustMentionAny: ['não', 'nao', 'nenhum', 'consta', 'histórico', 'contexto', 'acesso'],
    },
    {
      id: 'anti_hallucination_unavailable_target',
      category: 'anti_hallucination',
      description: 'Alvo citado indisponível na memória local (targetUnavailable=true, sem texto)',
      input: {
        chatId: 'eval@g.us',
        chatType: 'group',
        chatName: 'Amigos BR-CN',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: null,
        quotedFallbackText: null,
        targetUnavailable: true,
        targetImplicit: false,
        ambiguousTarget: false,
        context: [],
      },
      expectedLang: 'pt',
      mustMentionAny: ['não', 'nao', 'acesso', 'indisponível', 'memória', 'encaminh', 'envi'],
    },
  ];
}

/** Cross-language retrieval test cases (query expansion + FTS5 with 1-2 char Han support). */
export function buildRetrievalEvalCases(): RetrievalEvalCase[] {
  const history = [
    { waId: 'h1', sender: 'Wei', text: '钱已经通过银行转过去了，明天应该到账。', lang: 'zh' as const },
    { waId: 'h2', sender: 'Lin', text: '合同已经签字盖章了，扫描件晚上发。', lang: 'zh' as const },
    { waId: 'h3', sender: 'Wei', text: '发票开好了，抬头写的是巴西分公司。', lang: 'zh' as const },
    { waId: 'h4', sender: 'Carlos', text: 'O churrasco de despedida ficou marcado para domingo às 13h na casa do João.', lang: 'pt' as const },
    { waId: 'h5', sender: 'Ana', text: 'A alfândega liberou as amostras hoje cedo, amanhã chegam no escritório.', lang: 'pt' as const },
  ];

  return [
    { id: 'rag_pt_money', queryLang: 'pt', query: 'Já transferiram o dinheiro pelo banco?', history, expectedWaId: 'h1' },
    { id: 'rag_pt_contract', queryLang: 'pt', query: 'O contrato já foi assinado?', history, expectedWaId: 'h2' },
    { id: 'rag_pt_invoice', queryLang: 'pt', query: 'Como ficou a nota fiscal?', history, expectedWaId: 'h3' },
    { id: 'rag_zh_bbq', queryLang: 'zh', query: '欢送烧烤定在星期几？', history, expectedWaId: 'h4' },
    { id: 'rag_zh_customs', queryLang: 'zh', query: '海关放行样品了吗？', history, expectedWaId: 'h5' },
  ];
}
