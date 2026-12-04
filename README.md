# GeoPass

Sistema de reconhecimento de dispositivos por localização para autorização de acesso ao transporte.

## Objetivo do MVP

1. Cadastrar um dispositivo associado a uma conta.
2. Configurar uma área virtual de reconhecimento da estação.
3. Receber eventos de localização do dispositivo.
4. Consultar o saldo da carteira.
5. Retornar autorização **GREEN** ou **RED** para a estação.
6. Registrar cada autorização e cada débito de entrada sem duplicidade.

A autorização é por estação: GREEN significa elegibilidade para qualquer catraca de entrada daquela estação; RED significa bloqueio geral. A integração com os controladores das catracas será uma etapa posterior, com autorização do operador.

## Arquitetura inicial

- Aplicativo móvel: Flutter (Android/iOS), localização em segundo plano quando permitida pelo sistema operacional.
- Backend: Node.js + Express.
- Persistência: Neon PostgreSQL.
- Reconhecimento experimental: adaptador de eventos de localização, preparado para receber dados de GPS e, futuramente, de infraestrutura UWB compatível.
- Rede da estação: infraestrutura Wi-Fi/rede existente, mediante autorização do operador.

## Importante sobre hardware e precisão

GPS é calculado pelo próprio telefone e não pode ser lido diretamente por um equipamento externo. Para reconhecimento local de alta precisão por infraestrutura, será necessário validar um piloto com âncoras UWB e celulares compatíveis. Nem todos os aparelhos possuem UWB. O MVP começa com eventos simulados para validar regras, carteira e autorização; isso não representa ainda uma instalação UWB operacional.

## Estrutura

- `backend/`: API e regras de autorização.
- `database/`: esquema inicial PostgreSQL.
- `mobile/`: aplicativo móvel (próxima etapa).

## Desenvolvimento

Consulte `backend/README.md` para iniciar a API.
