import type { BudgetSnapshot } from '../budget/ledger.ts';
import { microsToUsd } from '../budget/pricing.ts';
import type { Lang } from '../domain/types.ts';

const usd = (micros: number): string => `US$ ${microsToUsd(micros).toFixed(2)}`;

export function budgetExceededReply(lang: Lang): string {
  return lang === 'zh' ? '本月 API 预算余额不足，无法开始新的请求。' : 'O saldo mensal da API é insuficiente para iniciar este pedido.';
}

export function audioUnavailableReply(lang: Lang, reason: 'too_long' | 'disabled' | 'unavailable'): string {
  if (lang === 'zh') {
    if (reason === 'too_long') return '这段语音超过允许的最大时长，无法转写。';
    if (reason === 'disabled') return '语音转写功能当前已关闭。';
    return '无法获取或转写这段语音（可能已过期或不在本地记录中）。';
  }
  if (reason === 'too_long') return 'Esse áudio ultrapassa a duração máxima permitida para transcrição.';
  if (reason === 'disabled') return 'A transcrição de áudio está desativada no momento.';
  return 'Não consegui obter ou transcrever esse áudio (pode ter expirado ou ser anterior à minha entrada no grupo).';
}

export function unsupportedMediaReply(lang: Lang): string {
  return lang === 'zh'
    ? '目前仅支持解读文字和语音消息，暂不支持图片、视频或文件。'
    : 'Interpreto apenas mensagens de texto e áudio; não leio imagens, vídeos ou arquivos.';
}

export function errorReply(lang: Lang): string {
  return lang === 'zh'
    ? '处理这条请求时遇到了临时故障，请稍后再试。'
    : 'Tive uma falha temporária ao processar seu pedido. Tente novamente em instantes.';
}

export function truncatedNotice(lang: Lang): string {
  return lang === 'zh'
    ? '\n\n（提示：回复达到长度上限，可能未完整显示，如需后续请直接回复继续。）'
    : '\n\n_(Aviso: a resposta atingiu o limite de tamanho e pode estar incompleta — responda pedindo para continuar se precisar do restante.)_';
}

export function statusReply(input: {
  botName: string;
  paused: boolean;
  budget: BudgetSnapshot;
  activeGroups: number;
  suspendedGroups: number;
  pendingLeaveGroups: number;
  pendingTranscripts: number;
}): string {
  const { paused, budget, botName } = input;
  return [
    `${botName} — ${paused ? 'PAUSADO' : 'ATIVO'}`,
    `Mês (${budget.month}): ${usd(budget.monthSpentMicros)} / ${usd(budget.monthlyLimitMicros)} · saldo ${usd(budget.monthlyRemainingMicros)}`,
    `Grupos: ${input.activeGroups} ativos · ${input.suspendedGroups} suspensos · ${input.pendingLeaveGroups} aguardando saída`,
    `Transcrições pendentes: ${input.pendingTranscripts}`,
  ].join('\n');
}
