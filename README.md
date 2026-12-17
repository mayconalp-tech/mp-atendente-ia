# MP Atendente IA

Servidor inicial da Malú, atendente virtual da MP Esquina do Açaí.

## O que já está preparado
- Verificação do webhook da Meta em `GET /webhook`.
- Recebimento de mensagens em `POST /webhook`.
- Geração de respostas com a API da OpenAI.
- Envio de respostas pela WhatsApp Cloud API.
- Segredos lidos somente por variáveis de ambiente.

## Requisitos
- Node.js 20 ou superior.
- Aplicativo Meta com WhatsApp Cloud API.
- Token de acesso e ID do número de telefone do WhatsApp.
- Chave da API da OpenAI.
- Hospedagem com HTTPS e suporte a Node.js.

## Configuração
Cadastre as variáveis listadas em `.env.example` no painel da hospedagem.
Nunca publique tokens, senhas ou chaves no GitHub.

## Rotas
- `GET /`: verificação simples de funcionamento.
- `GET /webhook`: verificação do callback da Meta.
- `POST /webhook`: recebimento de eventos do WhatsApp.

## Situação
Esta é a primeira estrutura técnica. Ainda precisa ser publicada em uma hospedagem HTTPS e conectada às credenciais reais da Meta e da OpenAI antes de atender clientes.
