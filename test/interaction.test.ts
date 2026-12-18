import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyInteraction, resolveResponseLang, type BotIdentity } from '../src/domain/interaction.ts';
import type { InboundMessage } from '../src/domain/types.ts';

const bot: BotIdentity = {
  ids: new Set(['5511900000000@s.whatsapp.net', '999000111@lid']),
  name: 'SinoBridge',
};

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    chatId: '1203630001@g.us',
    chatType: 'group',
    messageId: 'm1',
    sender: { jid: '5511888880000@s.whatsapp.net' },
    timestamp: 1_700_000_000_000,
    kind: 'text',
    text: '',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('domain/interaction', () => {
  it('stays 100% silent on non-trigger group messages, legacy slash commands, forwards and stickers', () => {
    const chatter = [
      'Bom dia pessoal!',
      '今天下午三点开会',
      'Alguém viu o SinoBridge hoje?',
      'Isso custa R$ 100!',
      'Pergunta: qual o prazo?',
      'https://example.com/t/123',
      'Muito bom!!',
      '/t oi',
      '/transcrever',
      '/status',
      'oi t',
      't',
      'email@SinoBridge t',
    ];
    for (const text of chatter) {
      const r = classifyInteraction(msg({ text }), { bot, chatType: 'group' });
      assert.equal(r.type, 'none', `unexpected trigger for "${text}"`);
    }
    const fwd = classifyInteraction(msg({ text: '@SinoBridge t', isForwarded: true }), {
      bot, chatType: 'group',
    });
    assert.equal(fwd.type, 'none');
    const stk = classifyInteraction(msg({ kind: 'sticker', text: '', quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } } }), {
      bot, chatType: 'group',
    });
    assert.equal(stk.type, 'none');
  });

  it('interprets lone mention as contextual explanation, delegates natural-language mentions, and handles @bot help', () => {
    const quoted = classifyInteraction(
      msg({ text: '@SinoBridge', mentions: ['999000111@lid'], quoted: { messageId: 'q1', text: '差不多' } }),
      { bot, chatType: 'group' },
    );
    assert.deepEqual(quoted, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'quoted', waId: 'q1' } });

    const prev = classifyInteraction(msg({ text: '@5511900000000', mentions: ['5511900000000@s.whatsapp.net'] }), {
      bot, chatType: 'group',
    });
    assert.deepEqual(prev, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' } });

    // Recognizes ICEstente via @ICEstente mention and passes natural-language instructions ("traduza pro ICE") directly to Gemini.
    const icestente: BotIdentity = { ids: bot.ids, name: 'ICEstente' };
    const natural = classifyInteraction(msg({ text: '@ICEstente traduza pro ICE', quoted: { messageId: 'q2' } }), {
      bot: icestente, chatType: 'group',
    });
    assert.deepEqual(natural, { type: 'request', intent: 'ask', instruction: 'traduza pro ICE', target: { kind: 'quoted', waId: 'q2' } });

    // @ICEstente help triggers zero-cost help; non-exact help stays a normal question.
    assert.deepEqual(classifyInteraction(msg({ text: '@ICEstente help' }), { bot: icestente, chatType: 'group' }), { type: 'help' });
    assert.deepEqual(classifyInteraction(msg({ text: '@5511900000000 HELP', mentions: ['5511900000000@s.whatsapp.net'] }), { bot: icestente, chatType: 'group' }), { type: 'help' });
    assert.equal(classifyInteraction(msg({ text: '@ICEstente preciso de help' }), { bot: icestente, chatType: 'group' }).type, 'request');
  });

  it('handles suffix `t` translation and continuation replies in groups without false positives', () => {
    const icestente: BotIdentity = { ids: bot.ids, name: 'ICEstente' };
    assert.deepEqual(
      classifyInteraction(msg({ text: '@ICEstente t', quoted: { messageId: 'q2' } }), { bot: icestente, chatType: 'group' }),
      { type: 'request', intent: 'translate', instruction: '', target: { kind: 'quoted', waId: 'q2' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '@5511900000000 T', mentions: ['5511900000000@s.whatsapp.net'] }), { bot: icestente, chatType: 'group' }),
      { type: 'request', intent: 'translate', instruction: '', target: { kind: 'previous' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: 'ola como vc esta @ICEstente t' }), { bot: icestente, chatType: 'group' }),
      { type: 'request', intent: 'translate', instruction: 'ola como vc esta', target: { kind: 'self' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '明天开会@ICEstente t' }), { bot: icestente, chatType: 'group' }),
      { type: 'request', intent: 'translate', instruction: '明天开会', target: { kind: 'self' } },
    );
    // Words ending in `t` or questions with words between @mention and `t` stay `ask`.
    assert.deepEqual(
      classifyInteraction(msg({ text: '@ICEstente qual a letra t' }), { bot: icestente, chatType: 'group' }),
      { type: 'request', intent: 'ask', instruction: 'qual a letra t', target: { kind: 'none' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '@ICEstente what' }), { bot: icestente, chatType: 'group' }),
      { type: 'request', intent: 'ask', instruction: 'what', target: { kind: 'none' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: 'e qual foi o valor?', quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } } }), {
        bot, chatType: 'group',
      }),
      { type: 'request', intent: 'continue', instruction: 'e qual foi o valor?', target: { kind: 'quoted', waId: 'b1' } },
    );
  });

  it('handles DM forwards, suffix `t`, natural instructions, lone mentions and ignores all stickers', () => {
    const dmOpts = { bot, chatType: 'direct' as const };

    // Forwarded text -> direct translation.
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 'teste encaminhado', isForwarded: true }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '', target: { kind: 'self' },
    });
    // Forwarded or direct audio -> brief contextual explanation.
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'audio', text: '', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'r1' }, isForwarded: true }), dmOpts),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'audio', text: '', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'r1' } }), dmOpts),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } },
    );
    // DM suffix `t` (inline, bare previous, quoted, or replying to bot).
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 'ola como vc esta t' }), dmOpts), {
      type: 'request', intent: 'translate', instruction: 'ola como vc esta', target: { kind: 'self' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '明天开会 @SinoBridge t' }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '明天开会', target: { kind: 'self' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 't' }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '', target: { kind: 'previous' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 't', quoted: { messageId: 'q_dm' } }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '', target: { kind: 'quoted', waId: 'q_dm' },
    });
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', text: 't', quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } } }), dmOpts),
      { type: 'request', intent: 'translate', instruction: '', target: { kind: 'quoted', waId: 'b1' } },
    );
    // Words ending in `t`, bare `help`, and legacy slash strings stay normal `ask` in DM.
    for (const text of ['what', 'chat', 'help', '/status', '/t oi', 'Me explique melhor o último áudio', '这批货什么时候发？']) {
      assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text }), dmOpts), {
        type: 'request', intent: 'ask', instruction: text, target: { kind: 'none' },
      });
    }
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '@SinoBridge help' }), dmOpts), { type: 'help' });
    // Lone @mention in DM targets previous message.
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '@SinoBridge', mentions: ['999000111@lid'] }), dmOpts), {
      type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' },
    });

    // All stickers in DM (lone, forwarded, quoting message, or replying to bot) are always ignored.
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '' }), dmOpts), { type: 'none' });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '', isForwarded: true }), dmOpts), { type: 'none' });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '', quoted: { messageId: 'q_s1' } }), dmOpts), { type: 'none' });
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '', quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } } }), dmOpts),
      { type: 'none' },
    );
  });

  it('resolves default response language simply (opposite for group translate/lone mention, requester/instruction for questions, dmLang for DM)', () => {
    // Group bare @mention or suffix `t` flips to the opposite of target language (pt ⇄ zh).
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '明天开会', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');

    // Questions / natural-language instructions default to instruction language or requester's predominant language.
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: 'o que ele falou em chinês?', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: '没听懂', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 1, zh: 9 }, targetLang: 'und' }), 'zh');

    // Direct chats default to dmLang (or instruction language when written natively; inline `<text> t` flips).
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'direct', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: 'Bom dia', chatType: 'direct', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
  });
});
