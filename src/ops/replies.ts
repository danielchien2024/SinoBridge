import type { Lang } from '../domain/types.ts';

export function introReply(botName: string): string {
  return [
    `Olá! Sou o ${botName}, intérprete bilíngue (português ⇄ chinês) para texto, áudio, imagens e documentos.`,
    `• *@${botName}* — explica a última mensagem ou a mensagem respondida no contexto do grupo`,
    `• *<texto> @${botName} t* ou *@${botName} t* — traduz direto (o texto escrito, a mensagem respondida ou a última mensagem)`,
    `• *@${botName} <pergunta>* — tira dúvidas (ou responda a uma mensagem minha para continuar)`,
    `• *@${botName} help* — mostra esta mensagem novamente`,
  ].join('\n');
}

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
    ? '目前支持文字、语音、图片（JPG/PNG/WEBP，最大 6 MB）及文档（PDF、XLSX、DOCX、CSV、TXT，最大 12 MB），暂不支持视频或其他格式。'
    : 'Interpreto texto, áudio, imagens (JPG/PNG/WEBP até 6 MB) e documentos (PDF, XLSX, DOCX, CSV e TXT até 12 MB); não leio vídeos ou outros formatos.';
}

export function mediaTooLargeReply(lang: Lang, maxMb: number): string {
  return lang === 'zh'
    ? `该文件超过 ${maxMb} MB 上限，无法读取。`
    : `Esse arquivo ultrapassa o limite de ${maxMb} MB e não pôde ser aberto.`;
}

export function mediaUnavailableReply(lang: Lang): string {
  return lang === 'zh'
    ? '无法获取或读取该文件（可能已过期、损坏或暂时不可用）。'
    : 'Não consegui abrir ou ler esse arquivo (pode ter expirado, estar corrompido ou indisponível no momento).';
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
