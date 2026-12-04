# GeoPass API

## Requisitos

- Node.js 20+
- Projeto Neon PostgreSQL

## Instalação

```bash
npm install
cp .env.example .env
npm run dev
```

Preencha `DATABASE_URL`, `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET`, `GEOPASS_API_URL` e `GEOPASS_FRONTEND_URL` no ambiente do backend. Nunca publique credenciais no GitHub.

## Rotas iniciais

- `GET /health`: verifica se a API está ativa.
- `POST /api/v1/location-events`: recebe evento de localização e retorna autorização da estação.

O endpoint de localização é uma base de protótipo. Antes de produção, serão adicionados autenticação forte por dispositivo, validação antifraude, precisão/idade do posicionamento, deduplicação e integração com o adaptador UWB.


## Fluxo de carteira e autorização

- `POST /api/v1/customer/login`: autentica o passageiro e devolve token de sessão.
- `GET /api/v1/customer/wallet`: saldo e histórico da carteira.
- `POST /api/v1/payments/mercadopago/preference`: cria checkout com valor escolhido pelo passageiro.
- `POST /api/v1/payments/mercadopago/webhook`: confirma assinatura e consulta o pagamento no Mercado Pago antes de creditar.
- `GET /api/v1/payments/:purchaseId/status`: consulta status sem alterar saldo.
- `POST /api/v1/location-events`: requer `eventId` UUID e faz autorização + débito atômico da tarifa da estação.

O retorno do navegador nunca credita saldo. O webhook é a única etapa que libera créditos após confirmação do provedor.
