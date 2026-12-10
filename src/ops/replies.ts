import type { BudgetDenyReason, BudgetSnapshot } from '../budget/ledger.ts';
import { microsToUsd } from '../budget/pricing.ts';
import type { Lang } from '../domain/types.ts';

const usd = (micros: number): string => `US$ ${microsToUsd(micros).toFixed(2)}`;

export function budgetExceededReply(lang: Lang, reason: BudgetDenyReason): string {
  if (lang === 'zh') {
    return reason === 'monthly_limit'
      ? '本月的 API 预算上限已达到，我暂时无法回答。下个月或调整预算后会自动恢复。'
      : '今天的 API 预算上限已达到，我暂时无法回答。明天会自动恢复。';
  }
  return reason === 'monthly_limit'
    ? 'O limite mensal de uso da API foi atingido. Volto a responder no próximo mês ou se o orçamento for ajustado.'
    : 'O limite diário de uso da API foi atingido. Volto a responder amanhã.';
}

export function monthlyAlertMessage(snap: BudgetSnapshot, botName = 'ICEstente'): string {
  return (
    `[${botName}] Alerta de orçamento (${snap.month}): consumo acumulado atingiu ${usd(snap.monthSpentMicros)} ` +
    `(alerta: ${usd(snap.monthlyAlertMicros)} | limite mensal: ${usd(snap.monthlyLimitMicros)}).`
  );
}

export function audioUnavailableReply(lang: Lang, reason: 'too_long' | 'failed' | 'disabled' | 'unavailable'): string {
  if (lang === 'zh') {
    if (reason === 'too_long') return '这段语音超过允许的最大时长，无法转写。';
    if (reason === 'disabled') return '语音转写功能当前已关闭。';
    return '无法获取或转写这段语音（可能已过期或不在本地记录中）。';
  }
  if (reason === 'too_long') return 'Esse áudio ultrapassa a duração máxima permitida para transcrição.';
  if (reason === 'disabled') return 'A transcrição de áudio está desativada no momento.';
  return 'Não consegui obter ou transcrever esse áudio (pode ter expirado ou ser anterior à minha entrada no grupo).';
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
  botName?: string;
  paused: boolean;
  budget: BudgetSnapshot;
  activeGroups: number;
  suspendedGroups: number;
  pendingLeaveGroups: number;
  pendingTranscripts: number;
}): string {
  const { paused, budget } = input;
  const botName = input.botName ?? 'ICEstente';
  return [
    `${botName} — ${paused ? 'PAUSADO' : 'ATIVO'}`,
    `Orçamento (${budget.day}): ${usd(budget.daySpentMicros)} / ${usd(budget.dailyLimitMicros)} (restante efetivo: ${usd(budget.effectiveDailyRemainingMicros)})`,
    `Mês (${budget.month}): ${usd(budget.monthSpentMicros)} / ${usd(budget.monthlyLimitMicros)} (alerta: ${usd(budget.monthlyAlertMicros)})`,
    `Grupos: ${input.activeGroups} ativos · ${input.suspendedGroups} suspensos · ${input.pendingLeaveGroups} aguardando saída`,
    `Transcrições pendentes: ${input.pendingTranscripts}`,
  ].join('\n');
}
