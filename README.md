# MP Atendente IA

Servidor inicial da Malú, atendente virtual da MP Esquina do Açaí.

## O que está preparado
- Verificação do webhook da Meta em `GET /webhook`.
- Recebimento de mensagens em `POST /webhook`.
- Respostas automáticas por regras e palavras-chave, sem depender da API paga da OpenAI.
- Envio de respostas pela WhatsApp Cloud API.
- Segredos lidos somente por variáveis de ambiente.

## Requisitos
- Node.js 20 ou superior.
- Aplicativo Meta com WhatsApp Cloud API.
- Token de acesso do WhatsApp e ID do número de telefone.
- Token de verificação do webhook.
- Segredo do app Meta para validar a assinatura dos webhooks.
- Hospedagem com HTTPS e suporte a Node.js.

## Configuração
Cadastre as variáveis listadas em `.env.example` no painel da hospedagem.
A versão inicial não exige `OPENAI_API_KEY`.
Nunca publique tokens, senhas ou chaves no GitHub.

## Rotas
- `GET /`: verificação simples de funcionamento.
- `GET /webhook`: verificação do callback da Meta.
- `POST /webhook`: recebimento de eventos do WhatsApp.

## Observação
As respostas são automáticas e limitadas aos assuntos programados. Perguntas fora dessas regras recebem uma mensagem orientando o cliente a falar com a equipe. Custos e limites da hospedagem e da plataforma WhatsApp continuam sujeitos às condições desses serviços.
