# Bot WhatsApp Baileys — Render 512 MB

Versão com correção para `No sessions | SessionError` em grupos e proteção contra backup de sessão inválido.

## Render

Build Command:

```txt
npm install
```

Start Command:

```txt
npm start
```

Depois de subir esta versão, faça deploy com cache limpo:

```txt
Manual Deploy > Clear build cache & deploy
```

## Variáveis importantes

```env
NODE_VERSION=20
BAILEYS_AUTH_DIR=/tmp/baileys-auth
DEBUG_SEND=true
SEND_TIMEOUT_MS=45000
SEND_RETRY_ATTEMPTS=2
SEND_RETRY_DELAY_MS=2500
RESET_ON_PERSISTENT_NO_SESSIONS=true
DELETE_REMOTE_SESSION_ON_AUTH_ERROR=true
SESSION_AUTOSAVE_MS=60000
```

## O que esta versão corrige

- Atualiza Baileys para `@whiskeysockets/baileys@6.7.19`.
- Usa `makeCacheableSignalKeyStore` quando disponível.
- Usa cache real de metadata de grupos.
- Aplica patch defensivo pós-instalação para builds com bug de grupos LID.
- Não salva backup automático quando a sessão está marcada como inválida.
- Remove backup remoto do Supabase quando detectar logout/401.
- Faz reset forte quando `No sessions` persistir depois das tentativas.

## Fluxo correto após instalar

Se já havia sessão quebrada, escaneie o QR novamente. A versão antiga restaurava sessão inválida do Supabase e entrava em loop de `401`; esta versão remove esse backup ruim quando detectar erro de autenticação.


## v11 — Painel Tailwind

- Frontend migrado para Tailwind CDN no `public/index.html`.
- Bootstrap CSS/JS removido; Bootstrap Icons mantido apenas para os ícones.
- Modais agora usam JavaScript vanilla (`showModal` / `hideModal`).
- Layout reorganizado com grid mais simétrico para logs, agendamentos, envio manual e preview.
- Mantidos filtros de log por tipo/limite/busca e filtro de agendamentos por múltiplos dias da semana.
- Mantida rotina de limpeza automática de logs via `LOG_AUTO_CLEAR_HOURS`, padrão 12h.


## v13 - ajustes de ruído de log e backup

- Backup automático padrão reduzido para 6h (`SESSION_AUTOSAVE_MS=21600000`).
- Backup automático só envia para o Supabase se os arquivos da sessão mudaram (`SESSION_BACKUP_ONLY_ON_CHANGE=true`).
- Eventos `groups.update` não aparecem mais no log por padrão; ative com `DEBUG_GROUP_EVENTS=true` se precisar debugar grupos.
- Listagem de grupos usa cache de 30 minutos e não chama o WhatsApp a cada 15 segundos.
- Se o WhatsApp retornar `rate-overlimit` ao listar grupos, o bot usa o cache local e registra no máximo um aviso a cada 10 minutos.

## v4.1 — IA orquestradora (opcional)

Tudo vem desligado. Sem as variáveis abaixo, o bot funciona igual à versão anterior. Medido localmente: 94 MB de RSS parado, igual à v4.0.13.

### Proteção do painel

- `PANEL_AUTH=true` passa a exigir token em todas as rotas `/api/*`. A `/api/health` continua aberta para o Uptime Robot.
- O token é o `PANEL_TOKEN` ou, se ele estiver vazio, o `MCP_AUTH_TOKEN`.
- O painel pede o token uma vez e guarda no navegador (`localStorage`).

### Mensagens recebidas para um webhook (ex.: n8n)

- `INBOUND_WEBHOOK_URL`: URL que recebe um `POST` com JSON.
- **Quem pode mandar** é escolhido no painel, no card "IA: quem pode mandar comandos": só os números da lista, todos os números ou ninguém. Fica salvo no config, que também vai para o Supabase. O 55 é colocado sozinho, e o número vale com ou sem o 9. Enquanto nada for salvo no painel, vale `INBOUND_ALLOWED_NUMBERS` (números separados por vírgula; vazio = nada é encaminhado). API: `GET/POST /api/entrada {modo, numeros, grupos}`. Se o WhatsApp mandar o seu número como LID, o log mostra `Entrada ignorada ... <número>`: acrescente esse número à lista.
- `INBOUND_WEBHOOK_SECRET`: vai no cabeçalho `X-Webhook-Secret`, para o n8n conferir.
- `INBOUND_ALLOW_GROUPS=true` também encaminha o que esses números mandarem em grupos.
- Os comandos `!ping`, `!echo`, `!status` e `menu` continuam sendo respondidos pelo bot e não vão para o webhook.
- O áudio vai em base64 em `audio.base64` (até `INBOUND_AUDIO_MAX_BYTES`, padrão 2 MB) e não fica guardado no bot.

```json
{ "id": "...", "chatJid": "55...@s.whatsapp.net", "isGroup": false, "remetente": ["55..."],
  "pushName": "...", "timestamp": 1797940000, "tipo": "audio", "texto": "",
  "audio": { "mimetype": "audio/ogg; codecs=opus", "segundos": 4, "ptt": true, "bytes": 12000, "base64": "..." } }
```

### Ferramentas novas no MCP

- `enviar_mensagem_contato { numero, mensagem }`: texto para um contato. O `numero` aceita o `chatJid` recebido no webhook.
- `enviar_audio { destino, audioBase64 | audioUrl, mimetype?, ptt? }`: manda uma mensagem de voz (ogg/opus, `ptt` padrão `true`) para um número, `chatJid`, id de grupo ou nome de grupo. Limite: `AUDIO_SEND_MAX_BYTES` (padrão 5 MB).

Enquanto a IA prepara a resposta, o bot marca a mensagem como lida e mostra "digitando..." (texto) ou "gravando áudio..." (áudio), renovando a cada 8 s até a resposta sair ou até `INBOUND_PRESENCE_MAX_MS` (padrão 90 s). Para desligar: `INBOUND_PRESENCE=false` e/ou `INBOUND_MARK_READ=false`.
