import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { detectLang, estimateTokens, fold, isBilingual, truncate } from '../src/domain/text.ts';

const PT_PHRASES: readonly string[] = [
  'Bom dia pessoal, tudo bem?',
  'Alguém sabe que horas começa a reunião de hoje?',
  'O fornecedor de Shenzhen mandou as amostras ontem à tarde.',
  'Conseguimos fechar o preço com 5% de desconto!',
  'Pessoal, vou atrasar uns 15 minutinhos no trânsito.',
  'Você pode confirmar o endereço de entrega?',
  'Acho que houve um mal-entendido sobre o prazo.',
  'Ele falou que só consegue embarcar na semana que vem.',
  'Beleza, combinado então!',
  'Obrigado pela ajuda, salvou demais.',
  'Cadê o comprovante do Pix?',
  'Precisamos revisar o contrato antes de assinar.',
  'Essa peça veio com defeito na pintura.',
  'Vou mandar um áudio explicando melhor.',
  'Já almoçaram? Tô morrendo de fome.',
  'Que horas você chega no aeroporto de Guarulhos?',
  'Não entendi muito bem o que ele quis dizer com isso.',
  'Pode deixar comigo que eu resolvo amanhã cedo.',
  'A alfândega liberou a carga hoje de manhã.',
  'Será que vale a pena pedir mais unidades?',
  'Tô saindo agora do escritório.',
  'Me avisa quando chegar em casa.',
  'Qual o valor do frete aéreo para São Paulo?',
  'Eles mudaram a data do jantar para sábado.',
  'Nossa, que caro! Melhor pesquisar outro lugar.',
  'Sim, concordo totalmente com você.',
  'Calma, vamos ver com tranquilidade.',
  'Manda a foto do documento no grupo, por favor.',
  'Ficou excelente o resultado final.',
  'A internet aqui caiu e voltei só agora.',
  'Tem certeza de que esse número está certo?',
  'Vamos marcar um café na quinta-feira?',
  'Ele ficou meio sem graça com a resposta.',
  'Aqui no Brasil a gente costuma fazer assim.',
  'Faltou incluir o imposto na conta.',
  'Depois me conta como foi a viagem!',
  'Já paguei o boleto hoje cedo.',
  'Não precisa se preocupar, tá tudo certo.',
  'Se precisar de tradução é só chamar.',
  'O projeto está andando super bem.',
  // Code-switching where requester is speaking Portuguese
  'o que é 发票?',
  'traduz 合同 por favor',
  'explica 辛苦了',
  'o que significa 关系 na prática?',
  'ele escreveu 好的 mas pareceu seco',
  'qual a diferença entre 麻烦 e 不好意思?',
  'pode explicar o termo 面子?',
  'eles sempre falam 差不多, o que quer dizer?',
  'mandei o código do WeChat dele',
  'a fábrica fica perto de 广州 mesmo?',
];

const ZH_PHRASES: readonly string[] = [
  '大家早上好！',
  '今天的会议几点开始？',
  '深圳的供应商昨天下午寄出了样品。',
  '价格谈妥了，给了百分之五的折扣。',
  '不好意思，路上堵车，我晚到十五分钟。',
  '麻烦确认一下收货地址。',
  '关于交货期，我觉得大家有点误会。',
  '他说最快下周才能发货。',
  '好的，那就这么定了！',
  '太感谢了，帮了大忙。',
  '转账凭证发一下吧。',
  '签字之前我们再核对一遍合同。',
  '这个零件的漆面有瑕疵。',
  '我发条语音详细说一下。',
  '你们吃午饭了吗？饿死了。',
  '你几点到圣保罗机场？',
  '我不太明白他这句话是什么意思。',
  '交给我吧，明天一早处理。',
  '海关今天早上放行了。',
  '要不要多订一批？',
  '我现在刚从公司出发。',
  '到家了说一声。',
  '空运到巴西运费多少钱？',
  '聚餐改到周六了。',
  '太贵了吧，再看看别家。',
  '对，我完全同意。',
  '别急，我们慢慢商量。',
  '把文件照片发群里吧。',
  '最后效果非常不错。',
  '刚才断网了，现在才连上。',
  '这个号码确定没错吗？',
  '周四一起喝杯咖啡？',
  '好',
  '钱',
  '合同',
  '发票',
  '开会',
  '辛苦了！',
  '没问题',
  '稍等一下',
  // Code-switching where requester is speaking Chinese
  '这是 WhatsApp 吗？',
  '把那个 PDF 发给我',
  '我明天去 São Paulo 出差',
  'Daniel 明天来吗？',
  '巴西的 churrasco 好吃吗？',
  '用 Pix 付款方便吗？',
  '这个 Excel 表格打不开',
  '明天 Zoom 会议链接发一下',
  '刚收到 DHL 的快递单号',
  '我们去 Guarulhos 接你',
];

describe('domain/text', () => {
  it('achieves >= 98% language detection accuracy across 100 real pt/zh & code-switching phrases', () => {
    let correct = 0;
    const failures: string[] = [];
    for (const s of PT_PHRASES) {
      const got = detectLang(s);
      if (got === 'pt') correct++;
      else failures.push(`expected pt, got ${got}: "${s}"`);
    }
    for (const s of ZH_PHRASES) {
      const got = detectLang(s);
      if (got === 'zh') correct++;
      else failures.push(`expected zh, got ${got}: "${s}"`);
    }
    const total = PT_PHRASES.length + ZH_PHRASES.length;
    const accuracy = correct / total;
    assert.equal(total, 100);
    assert.ok(accuracy >= 0.98, `accuracy ${(accuracy * 100).toFixed(1)}% < 98%:\n${failures.join('\n')}`);
  });

  it('returns und for empty, punctuation, emojis and numbers', () => {
    for (const s of ['', '   ', '?', '12345', '👍👍', 'a', null, undefined]) {
      assert.equal(detectLang(s), 'und');
    }
  });

  it('detects genuinely bilingual pt/zh prose without false positives on proper nouns or short quoted terms', () => {
    assert.equal(isBilingual('O frete subiu 200 USD，周五前要确认提单'), true);
    assert.equal(isBilingual('Contrato assinado hoje. 合同今天已经签好了'), true);
    assert.equal(isBilingual('这是 ICE 的合同，请确认一下 NCM 和 LI'), false);
    assert.equal(isBilingual('O fornecedor mandou 发票 ontem'), false);
    assert.equal(isBilingual('Bom dia pessoal, tudo bem?'), false);
    assert.equal(isBilingual('明天上午十点开会'), false);
  });

  it('estimates tokens, folds diacritics, and truncates safely', () => {
    assert.ok(estimateTokens('合同明天签') >= 5);
    assert.ok(estimateTokens('olá mundo') >= 2);
    assert.equal(fold('Tradução e Reuniões'), 'traducao e reunioes');
    assert.equal(truncate('abcdef', 4), 'abc…');
    assert.equal(truncate('abc', 4), 'abc');
  });
});
