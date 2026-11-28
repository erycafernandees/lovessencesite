# Faturação no CRM

A função `facturalusa-api` exige sessão administrativa com MFA e perfil owner ou manager. Publicar com verificação JWT ativa.

`prepare` recebe `kind` (order/project) e `id`, lê os dados guardados no servidor e regista uma preparação em `audit_log` (`invoice.prepare`). Usa fatura simplificada, M10, nomes individuais dos artigos e NIF quando indicado. Confere artigos, desconto, portes e total. Devolve a preparação e o texto do email para revisão; não emite documentos nem envia mensagens.

`test-pdf` usa exclusivamente `FACTURALUSA_TEST_TOKEN` e `FACTURALUSA_TEST_CUSTOMER`. Verifica primeiro que a subscrição é de testes e está ativa. Se a consulta de estado devolver 403, aceita exclusivamente a impressão SHA-256 da chave já conferida na subscrição TESTE e nos respetivos registos da API (ID 27628). Uma chave nova ou de produção não pode usar esta alternativa. O cliente tem de ser consumidor final, sem email nem telemóvel. O exemplo fixo contém 2 × Vila Encantada a 11,90 €, usa FS, série LE 62439 e M10. O artigo tem nome próprio no fornecedor. A referência externa fixa permite repetir o pedido sem criar outra venda. Email e SMS estão desativados explicitamente.

O botão **Fatura de teste** permite pedir o PDF sem abrir uma encomenda real. **Preparar fatura**, dentro de cada encomenda, guarda a preparação e apresenta o email para revisão.

## Estado verificado em 28/11/2026

Os 103 testes automáticos e a construção/validação do site passaram. As consultas a `subscription/*` devolvem HTTP 403, embora a mesma chave possa aceder a vendas, clientes, artigos e séries. Após conferir a associação da chave à subscrição TESTE, o exemplo foi emitido: ID 1685922, FS LE/2, 23,80 €, sem email nem SMS. O PDF original foi descarregado e conferido visualmente: logótipo coração geométrico, Vila Encantada, M10 e marca de formação.

A emissão em produção e o envio a clientes continuam por implementar, após aprovação do exemplo. A morada mantém-se como configurada no fornecedor enquanto se aguarda o suporte, conforme decisão da proprietária. Não se altera o PDF certificado para ocultar campos.

Validação local: `npm run test:security`, `npm run build` e `npm run validate`.
