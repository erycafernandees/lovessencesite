# Faturação no CRM

A função `facturalusa-api` exige sessão administrativa com MFA e perfil owner ou manager. Publicar com verificação JWT ativa.

`prepare` recebe `kind` (order/project) e `id`, lê os dados guardados no servidor e regista uma preparação em `audit_log` (`invoice.prepare`). Usa fatura simplificada, M10, nomes individuais dos artigos e NIF quando indicado. Confere artigos, desconto, portes e total. Devolve a preparação e o texto do email para revisão; não emite documentos nem envia mensagens.

`test-pdf` usa exclusivamente `FACTURALUSA_TEST_TOKEN` e `FACTURALUSA_TEST_CUSTOMER`. Verifica primeiro que a subscrição é de testes e está ativa. O exemplo fixo contém 2 × Vila Encantada a 11,90 €, usa FS, série LE 62439 e M10. O artigo tem nome próprio no fornecedor. A referência externa fixa permite repetir o pedido sem criar outra venda. Email e SMS estão desativados explicitamente.

O botão **Fatura de teste** permite pedir o PDF sem abrir uma encomenda real. **Preparar fatura**, dentro de cada encomenda, guarda a preparação e apresenta o email para revisão.

## Estado verificado em 28/11/2026

Os 101 testes automáticos e a construção/validação do site passaram. A chamada real a `/subscription/status` com a chave de testes guardada devolveu HTTP 403; a emissão de exemplo não chegou a ser executada. É necessário corrigir o acesso à subscrição de testes para obter o PDF.

A emissão em produção e o envio a clientes continuam por implementar, após aprovação do exemplo. O logótipo e a apresentação da morada dependem do modelo de impressão da Facturalusa e precisam de ser conferidos no PDF original; não se deve alterar ou editar o PDF certificado para ocultar campos.

Validação local: `npm run test:security`, `npm run build` e `npm run validate`.
