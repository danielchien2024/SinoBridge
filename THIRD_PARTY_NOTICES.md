# Avisos de terceiros (Third-Party Notices)

Este arquivo registra o código e o material de terceiros reutilizados no SinoBridge, com as respectivas licenças.

## WispBot

- **Projeto:** https://github.com/najibelmokhtari/wispbot
- **Versão de referência:** commit `6e48097`
- **Licença:** MIT
- **Uso no SinoBridge:** referência arquitetural e reaproveitamento seletivo de padrões de normalização de mensagens, reconexão e detecção offline do Baileys (reescritos em TypeScript para Baileys v7).

| Arquivo SinoBridge | Origem WispBot | Tipo de uso |
|---|---|---|
| `src/whatsapp/normalize.ts` | `src/bot.js` (L183–247) | Padrões de extração de texto, mídia, citação e mapeamento de tipos adaptados para Baileys v7 |
| `src/whatsapp/baileys-adapter.ts` | `src/bot.js` (L623–664, L987–1267) | Padrões de espera exponencial na reconexão, detecção de mensagens offline e coleta de LIDs (sem autoatualização) |

```
MIT License

Copyright (c) 2026 Najib El Mokhtari

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Modelo de cabeçalho para arquivos portados

```ts
// Portions adapted from WispBot (https://github.com/najibelmokhtari/wispbot)
// Copyright (c) 2026 Najib El Mokhtari — MIT License (see THIRD_PARTY_NOTICES.md)
```
