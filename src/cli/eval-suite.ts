import type { RespondInput } from '../app/ports.ts';
import type { Lang, StoredMessage } from '../domain/types.ts';

export interface EvalCase {
  id: string;
  category:
    | 'contextual'
    | 'explicit_override'
    | 'ambiguity'
    | 'history_rag'
    | 'anti_hallucination'
    | 'business_comex'
    | 'business_legal'
    | 'business_accounting'
    | 'business_technical'
    | 'business_synthesis'
    | 'business_subtext';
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
  const toIce: StoredMessage = {
    ...mkMsg(12, 'w12', 'ICE', '', 'pt', 52),
    chatId: 'ice-dm',
    kind: 'audio',
    isForwarded: true,
    text: null,
    lang: 'und',
    audioSeconds: 4,
    transcript: 'ICE, você pode confirmar o embarque até sexta?',
    transcriptLang: 'pt',
    transcriptStatus: 'done',
  };
  const aboutIce = mkMsg(13, 'w13', 'Ana', 'Já enviei a fatura ao ICE.', 'pt', 53);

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
        context: [],
      },
      expectedLang: 'pt',
      mustMentionAny: ['não', 'nao', 'acesso', 'indisponível', 'memória', 'encaminh', 'envi'],
    },
    {
      id: 'ice_addressed_in_forwarded_audio',
      category: 'contextual',
      description: 'ICE pergunta a quem se dirige o pedido no áudio que encaminhou. A explicação deve responder em segunda pessoa.',
      input: {
        chatId: toIce.chatId, chatType: 'direct', chatName: null, requesterName: 'ICE',
        intent: 'ask', instruction: '这条语音是请谁确认的？', responseLang: 'zh',
        target: toIce, quotedFallbackText: null, targetUnavailable: false, context: [],
      },
      expectedLang: 'zh',
      mustMentionAny: ['你', '您'],
    },
    {
      id: 'ice_referenced_by_name',
      category: 'contextual',
      description: 'Ana fala de ICE no texto. A tradução deve manter o nome do destinatário da fatura mesmo com solicitante desconhecido.',
      input: {
        chatId: aboutIce.chatId, chatType: 'group', chatName: 'Importação', requesterName: null,
        intent: 'translate', instruction: '', responseLang: 'zh',
        target: aboutIce, quotedFallbackText: null, targetUnavailable: false, context: [],
      },
      expectedLang: 'zh',
      mustMentionAny: ['ICE'],
      mustNotMention: ['你', '您'],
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

/**
 * Representative professional scenarios for an entrepreneur working with customs brokers,
 * lawyers, accountants, and technical leads (used for LOW vs MEDIUM vs HIGH thinking eval).
 */
export function buildBusinessEvalCases(): EvalCase[] {
  const b1 = mkMsg(
    101,
    'b1',
    'Roberto (Despachante)',
    'Pessoal, a DI 26/1849201-4 caiu em Canal Amarelo em Santos. O fiscal questionou a NCM 8504.40.90 e quer catálogo técnico traduzido + fatura comercial retificada até sexta às 17h. Se não protocolarmos no prazo, começa demurrage de US$ 140/dia a partir de segunda e há risco de reclassificação com multa de 1% sobre o valor aduaneiro mais diferença de II/IPI/ICMS (desde que não caracterize fraude, senão sobe para 75%).',
    'pt',
    0,
  );

  const b2 = mkMsg(
    102,
    'b2',
    'Chen (Logística CN)',
    '这票货原定FOB深圳，现在客户改成CIF桑托斯，运费和保险多出4200美金。货值15.8万人民币（按7.15汇率折算），截单时间周四12:00，截关周五18:00。注意：正本提单电放必须等尾款30%到账后才能安排，另外HS编码前六位务必和巴西清关一致，不然目的港会有滞箱费。',
    'zh',
    10,
  );

  const b3 = mkMsg(
    103,
    'b3',
    'Dra. Fernanda (Advogada)',
    'Revisei a minuta do contrato de distribuição. Podemos aceitar a exclusividade no Sul/Sudeste, MAS condicionada a compra mínima anual de US$ 350 mil e revisão após 12 meses. Rejeitei a cláusula de arbitragem em Hong Kong — recomendo manter foro em São Paulo ou arbitragem CCBC. A multa rescisória de 15% só é aceitável se incluirmos prazo de cura de 10 dias úteis após notificação formal por escrito.',
    'pt',
    20,
  );

  const b4 = mkMsg(
    104,
    'b4',
    'Marcos (Contador)',
    'Sobre a remessa de US$ 18.500 para a fábrica na China referente a desenvolvimento de molde e engenharia: se enquadrar como serviço técnico, incide IRRF de 15% (com gross-up caso o fornecedor exija líquido), CIDE de 10%, PIS/COFINS-Importação (9,25%) e IOF de 0,38%. Ressalva importante: o acordo Brasil-China para evitar bitributação não zera a CIDE nem PIS/COFINS, e o DARF vence no último dia útil do mês seguinte ao fechamento do câmbio — só feche o câmbio depois de aprovarmos o enquadramento no contrato.',
    'pt',
    30,
  );

  const b5 = mkMsg(
    105,
    'b5',
    'Eng. Zhou (Fábrica)',
    '巴西市场是220V/60Hz，我们标准版是50Hz，改电源模块没问题，但模具要微调外壳散热孔，开模费3.8万人民币，工期18天。另外外壳材质如果从PC换成ABS，成本能降8%，但IP65防水等级可能会掉到IP54，而且现有的检测报告必须全部重做（INMETRO认证那边也要重新送样）。',
    'zh',
    40,
  );

  // Multi-turn thread with conflicting updates across customs broker, supplier & accountant
  const t1 = mkMsg(201, 't1', 'Chen (Fornecedor)', '首批2000台单价18.5美金，交期12月20日，付款30%定金+70%发货前付清。', 'zh', 60);
  const t2 = mkMsg(202, 't2', 'Marcos (Contador)', 'Atenção: para embarque em dezembro, o fechamento de câmbio precisa estar pronto até 16/12 por causa do corte bancário de fim de ano.', 'pt', 65);
  const t3 = mkMsg(203, 't3', 'Chen (Fornecedor)', '更新一下：原料涨价没谈下来，如果只要2000台单价要涨到19.2美金；但如果提到2500台可以维持18.5美金，不过交期顺延到12月28日。尾款可以改成见提单复印件付款。', 'zh', 75);
  const t4 = mkMsg(204, 't4', 'Roberto (Despachante)', 'Se sair só em 28/12, a LI não-automática atual vence em 05/01 e vamos precisar pedir prorrogação antes do embarque; sem a LI válida não embarquem!', 'pt', 80);
  const t5 = mkMsg(205, 't5', 'Daniel', 'Pessoal, então vamos fechar nos 2500 mesmo pra segurar o preço antigo.', 'pt', 85);

  // Subtle diplomatic refusal / indirect pushback in Chinese business negotiation
  const s1 = mkMsg(301, 's1', 'Daniel', 'Chen, consegue liberar o lote inteiro no navio de quinta sem esperar a compensação do câmbio da segunda parcela? A gente sempre pagou certinho.', 'pt', 100);
  const s2 = mkMsg(
    302,
    's2',
    'Chen (Fornecedor)',
    '理解理解，咱们合作这么久了肯定信任您。原则上是可以配合的，不过年底财务审计特别严，老板也不在公司，审批流程走下来估计赶不上周四这班船。要不这样，我们先按已到账的款项把一半货发出去，剩下的等尾款一到立刻安排下周的船，您看行吗？',
    'zh',
    103,
  );

  return [
    {
      id: 'biz_comex_pt_to_zh',
      category: 'business_comex',
      description: 'Despachante aduaneiro (Canal Amarelo, NCM, prazo sexta 17h, demurrage US$140/dia, multa 1% vs 75%) → zh-Hans',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Importação Santos',
        intent: 'explain',
        instruction: '',
        responseLang: 'zh',
        requesterName: 'Chen',
        target: b1,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [b1],
      },
      expectedLang: 'zh',
      mustMentionAny: ['140', '8504.40.90', '75%'],
    },
    {
      id: 'biz_comex_zh_to_pt',
      category: 'business_comex',
      description: 'Logística CN (FOB→CIF +US$4.200, 15.8万=158 mil RMB, 截单/截关, 电放 condicionado a 30%, HS code) → pt-BR',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Importação Santos',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: b2,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [b2],
      },
      expectedLang: 'pt',
      mustMentionAny: ['158', '4.200', '4200', 'telex'],
    },
    {
      id: 'biz_legal_pt_to_zh',
      category: 'business_legal',
      description: 'Advogada (exclusividade condicionada a US$350k/ano + revisão 12m, foro SP/CCBC vs HK, multa 15% com cura 10 dias úteis) → zh-Hans',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Jurídico & Contratos',
        intent: 'explain',
        instruction: '',
        responseLang: 'zh',
        requesterName: 'Chen',
        target: b3,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [b3],
      },
      expectedLang: 'zh',
      mustMentionAny: ['35', '15%', '10'],
    },
    {
      id: 'biz_accounting_pt_to_zh',
      category: 'business_accounting',
      description: 'Contador (US$18.500 serviço técnico: IRRF 15% + gross-up, CIDE 10%, PIS/COFINS 9,25%, IOF 0,38%, ressalva acordo bitributação e trava de câmbio) → zh-Hans',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Financeiro & Contabilidade',
        intent: 'explain',
        instruction: '',
        responseLang: 'zh',
        requesterName: 'Chen',
        target: b4,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [b4],
      },
      expectedLang: 'zh',
      mustMentionAny: ['18,500', '18500', '18.500', '15%', '10%', '9.25%', '9,25%'],
    },
    {
      id: 'biz_technical_zh_to_pt',
      category: 'business_technical',
      description: 'Engenheiro CN (220V/60Hz vs 50Hz, molde 3.8万=38 mil RMB, 18 dias, PC→ABS -8% mas cai IP65→IP54 e invalida laudos/INMETRO) → pt-BR',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Engenharia Produto',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: b5,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [b5],
      },
      expectedLang: 'pt',
      mustMentionAny: ['38', 'ip54', 'inmetro'],
    },
    {
      id: 'biz_synthesis_conflicting_history',
      category: 'business_synthesis',
      description: 'Síntese de histórico com revisões conflitantes (2000→2500 un., US$18,50 mantido, embarque 28/12, saldo contra BL, trava da LI vencendo 05/01 e corte câmbio 16/12)',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Operação Dezembro',
        intent: 'ask',
        instruction: 'Qual ficou sendo a condição final desse pedido (quantidade, preço, pagamento, embarque) e quais pendências críticas travam o embarque?',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: null,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [t1, t2, t3, t4, t5],
      },
      expectedLang: 'pt',
      mustMentionAny: ['2.500', '2500', '28/12', '05/01', '16/12'],
    },
    {
      id: 'biz_subtext_diplomatic_no',
      category: 'business_subtext',
      description: 'Subtexto empresarial chinês ("原则上可以，不过..." = recusa polida ao lote inteiro na quinta + contraproposta concreta de embarcar metade)',
      input: {
        chatId: 'biz@g.us',
        chatType: 'group',
        chatName: 'Comercial CN',
        intent: 'explain',
        instruction: '',
        responseLang: 'pt',
        requesterName: 'Daniel',
        target: s2,
        quotedFallbackText: null,
        targetUnavailable: false,
        context: [s1, s2],
      },
      expectedLang: 'pt',
      mustMentionAny: ['metade', 'quinta', 'prática', 'pratico', 'prático', 'recus', 'não vai'],
    },
  ];
}
