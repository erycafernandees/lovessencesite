# Faturação no CRM

A função `facturalusa-api` exige sessão administrativa com MFA e perfil owner ou manager. Publicar com verificação JWT ativa.

`prepare` recebe `kind` (order/project) e `id`, lê os dados guardados no servidor e regista uma preparação em `audit_log` (`invoice.prepare`). Usa fatura simplificada, M10, nomes individuais dos artigos e NIF quando indicado. Confere artigos, desconto, portes e total. Devolve a preparação e o texto do email para revisão; não emite documentos nem envia mensagens.

`test-pdf` usa exclusivamente `FACTURALUSA_TEST_TOKEN` e `FACTURALUSA_TEST_CUSTOMER`. Verifica primeiro que a subscrição é de testes e está ativa. Se a consulta de estado devolver 403, aceita exclusivamente a impressão SHA-256 da chave já conferida na subscrição TESTE e nos respetivos registos da API (ID 27628). Uma chave nova ou de produção não pode usar esta alternativa. O cliente tem de ser consumidor final, sem email nem telemóvel. O exemplo fixo contém 2 × Vila Encantada a 11,90 €, usa FS, série LE 62439 e M10. O artigo tem nome próprio no fornecedor. A referência externa fixa permite repetir o pedido sem criar outra venda. Email e SMS estão desativados explicitamente.

O botão **Fatura de teste** permite pedir o PDF sem abrir uma encomenda real. **Preparar fatura**, dentro de cada encomenda, guarda a preparação e apresenta o email para revisão.

## Estado verificado em 28/11/2026

Os 103 testes automáticos e a construção/validação do site passaram. As consultas a `subscription/*` devolvem HTTP 403, embora a mesma chave possa aceder a vendas, clientes, artigos e séries. Após conferir a associação da chave à subscrição TESTE, o exemplo foi emitido: ID 1685922, FS LE/2, 23,80 €, sem email nem SMS. O PDF original foi descarregado e conferido visualmente: logótipo coração geométrico, Vila Encantada, M10 e marca de formação.

O modelo foi aprovado pela proprietária. A emissão e entrega em produção estão implementadas, mas continuam desativadas até concluir a ligação à subscrição real e comunicar a série à AT. A morada mantém-se como configurada no fornecedor enquanto se aguarda o suporte. Não se altera o PDF certificado para ocultar campos.

## Emissão e entrega

- `invoice_settings` guarda aprovação, instante de ativação, série verificada e impressão SHA-256 da chave real. O segredo fica exclusivamente em `FACTURALUSA_PRODUCTION_TOKEN` no servidor; a chave de testes não pode ativar produção.
- `invoice_jobs` guarda uma preparação por encomenda (ou por projeto, incluindo encomendas associadas), referência fiscal, PDF original e confirmação do email. As duas tabelas são privadas, com RLS e acesso apenas pelo servidor.
- O webhook Stripe só coloca na fila pagamentos integrais de novos Checkouts reais criados após a ativação. Não há recuperação automática de encomendas antigas. Os registos manuais são emitidos pela ação explícita **Emitir e enviar fatura** no CRM.
- O processamento exige pagamento integral, ausência de reembolso/cancelamento, totais consistentes e o mesmo retrato de dados que foi preparado. Uma alteração exige nova revisão antes de emitir ou enviar.
- Os artigos são criados com os respetivos nomes; portes são uma linha própria com M10. O sumário calculado pela Facturalusa tem de coincidir com o total da encomenda antes da emissão.
- Referência externa estável e chave única impedem a duplicação de documentos. O bloqueio temporário de processamento impede execuções concorrentes. Um documento emitido é guardado antes de iniciar o envio.
- O email utiliza a cópia revista no CRM e anexa o PDF original. A chave de repetição é fixa por fatura; após 23 horas, um resultado de envio desconhecido exige revisão em vez de reenvio automático.
- O processo `invoice-worker`, autenticado por OIDC de um único workflow GitHub, tenta as entregas pendentes a cada 15 minutos, até cinco tentativas. Não atua enquanto a configuração real estiver incompleta.
- A cliente com aprovação individual pendente continua excluída através de uma impressão do email guardada em configuração privada; a aprovação geral do modelo não remove essa exclusão.

As ações `status`, `document` e `prepare` consultam o estado. `issue` solicita emissão e envio. Só a proprietária pode executar `activate`, e a configuração real tem de estar previamente verificada no servidor.

Validação da implementação: 109 testes automáticos passaram, construção e validação do site concluídas. A base de dados confirmou exclusão mútua do processamento, unicidade por encomenda e ausência de acesso direto dos perfis públicos. O fluxo real completo aguarda a chave e a configuração da série; nenhuma fatura real ou email de cliente foi criado durante esta implementação.

Validação local: `npm run test:security`, `npm run build` e `npm run validate`.
