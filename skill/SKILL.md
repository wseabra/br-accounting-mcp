---
name: br-accounting-caixa
description: >-
  Skill para reconciliar e lançar movimentações no Caixa do Portal Contábil PJ
  via microserviço MCP `accounting` no gateway `dino` (`accounting__*`), sem precisar
  abrir o navegador. Use quando o usuário pedir para "lançar", "atualizar", "corrigir",
  "retificar" ou "conferir/bater" o Caixa, conciliar impostos (DAS, DARF Unificado,
  TFE, INSS, IRRF) ou classificar retiradas do sócio (pró-labore e distribuição de
  lucros antecipados).
---

# Portal Contábil PJ — Caixa (via Dino MCP `accounting__*`)

## Objetivo e Regras Contábeis Inegociáveis

Esta skill concentra **todas as regras de negócio contábeis** da conciliação do Caixa, delegando toda a comunicação HTTP, sessão por cookie, keepalive e extração de PDF ao microserviço **`br-accounting-mcp`** no servidor `dino` (tools `accounting__*` no Super MCP `/mcp` ou nomes curtos em `/mcp/accounting`).

- **"Lançamentos Caixa" é a fonte de verdade para categorização.** As transações do extrato bancário (`extrato.transacoes`) trazem `idContaUsuario` e `predicts` sugeridos automaticamente — **nunca confie neles** (costumam misturar pró-labore com lucros e classificar DARF Unificado como categoria única).
- **O que importa é o total por categoria, não a contagem de PIX/transferências:**
  - **Entradas:** soma das entradas do extrato (`valor > 0`).
  - **Impostos:** lançamentos separados **1:1 com cada guia/tributo** (DARF Unificado sempre dividido em INSS cód. `1099` + IRRF cód. `0561` conforme o PDF da guia).
  - **Pró-labore:** valor bruto oficial confirmado na folha/Recibo da competência (`totalProventos` / `salarioBase`), nunca estimado a partir de um PIX.
  - **Distribuição de Lucros Antecipados:** `total de saídas ao sócio no extrato - pró-labore oficial` (consolidado ou dividido como for mais claro; se um único PIX misturar pró-labore + lucros, divida-o em dois lançamentos).
- **Dupla contagem entre meses vizinhos:** o pró-labore de uma competência costuma ser pago no mês seguinte (`M-1` pago em `M`). Sempre confira `M-1`, `M` e `M+1` antes de fechar para garantir que o pró-labore da competência não esteja duplicado.
- **Ignore lançamentos `SISTEMA`:** itens com `confirmadoViaSistema === true` (ex.: `"Pagamento Mensalidade Sistema..."`) são gerados automaticamente e **não entram** no batimento contra o extrato.
- **Nunca solicite nem manipule cookies no chat:** se a sessão expirar, direcione o usuário à extensão Firefox `BR Accounting → Dino MCP` (1 clique) ou ao dashboard protegido `https://<your-dino-host>/apps/accounting/` para renovar o cookie com segurança.

---

## Passo 0 — Validar Sessão e Mês Alvo

1. Confirme com o usuário qual **mês/ano** processar (se ainda não informado).
2. Chame `session_status` (`accounting__session_status`, com `live_check: true`) — ou vá direto para `get_month_snapshot` se quiser economizar uma chamada.
3. **Se `authenticated: false` ou erro de sessão expirada/não configurada:**
   - Pare e avise o usuário que a sessão do portal contábil no servidor `dino` precisa ser atualizada.
   - Oriente-o a usar a extensão Firefox **BR Accounting → Dino MCP** (1 clique) ou abrir **`https://<your-dino-host>/apps/accounting/`**, colar o header `Cookie` / `Copy as cURL`, clicar em **"Salvar e Validar Sessão"** e avisar para retomar.

---

## Passo 1 — Coleta Unificada em 1 Chamada (`get_month_snapshot`)

Chame `get_month_snapshot({ ano, mes })` para obter em paralelo:
- `extrato` (resumo + `transacoes` paginadas do mês `M`, já com `dataIso` em `YYYY-MM-DD`).
  - *Fallback:* se `extrato.extrato.situacao !== "IMPORTADO"` ou não houver transações importadas, peça o CSV do extrato PJ ao usuário (`Data, Categoria, Lançamento, Descrição, Entrada, Saída, Saldo do dia`).
- `caixaPrev` (`M-1`), `caixaAtual` (`M`, com `categoriasAtivas`, `socios` e `guiasImposto`) e `caixaNext` (`M+1`).
- `prolaborePrev` (`M-1`) e `prolaboreAtual` (`M`).
- `impostosAtual` (guias com vencimento/pagamento no mês `M`).

Separe as transações do extrato em 3 grupos:
1. **Entradas** (`valor > 0`: recebimentos de clientes, aportes PF → PJ) — some o total.
2. **Impostos pagos** (DARF Unificado, Simples Nacional / DAS, TFE etc.) — sempre 1:1 com a guia/tributo.
3. **Saídas ao sócio** (PIX enviados ao nome do sócio/titular, de qualquer valor) — some o total.

---

## Passo 2 — Pró-labore Oficial e Retiradas do Sócio

1. Verifique em `prolaborePrev.folhas` (`M-1`) e `prolaboreAtual.folhas` (`M`) qual competência tem pró-labore oficial (`totalProventos` / `salarioBase`) que ainda não foi lançado em `caixaPrev`, `caixaAtual` ou `caixaNext`. (Em geral, a competência `M-1` é paga no mês `M`.)
2. **Checagem de duplicidade:** garanta que esse valor de competência não está lançado em dois meses vizinhos. Se houver duplicidade, mantenha no mês em que o dinheiro realmente saiu da conta e planeje excluir o duplicado do outro mês.
3. **Cálculo das saídas ao sócio:**
   - `Sócios - Pró-labore` = `totalProventos` oficial da competência (sempre confira o valor retornado pela API — ele pode mudar de mês para mês).
   - `Sócios - Distribuição de Lucros Antecipados` = `total de saídas ao sócio no extrato - pró-labore oficial`.
   - Se um único PIX for maior que o pró-labore oficial, divida-o em dois lançamentos (pró-labore oficial + diferença em distribuição). Se os PIX já baterem separados, apenas confirme a soma.

---

## Passo 3 — Decompor "DARF Unificado" (`read_tax_guide_pdf`)

"DARF Unificado" quase sempre agrupa dois tributos distintos num único documento:
- **INSS** — código `1099` → `Impostos - INSS (GPS)`
- **IRRF sobre pró-labore** — código `0561` → `Impostos - IRRF`

Nunca lance o valor inteiro apenas como INSS nem aceite uma categoria genérica como "Retenções Federais Unificadas".

1. Localize o `id` da guia de **DARF Unificado** em `impostosAtual.impostos` (o `valor` deve bater com o boleto no extrato).
2. Chame `read_tax_guide_pdf({ id_guia })` — o servidor baixa a guia e devolve `darfComposition` (códigos + valores parseados) e `rawText` completo do PDF.
3. Confira `darfComposition` e `rawText` linha por linha (nunca confie só no `filename` como `INSS-DARF-xxxx.pdf`).
4. **Checagem cruzada:** valide que a soma das partes bate exatamente com o valor total do DARF no extrato e que o INSS (código `1099`) corresponde a ≈ 11% do `salarioINSS` / pró-labore bruto oficial da mesma competência. Opcionalmente, chame `get_prolabore({ ano, mes, include_movements: true })` para conferir os movimentos discriminados da folha.

---

## Passo 4 — Mapa de Categorias (`id_conta_usuario`) e Vínculos (`id_vinculo`)

Os IDs de categoria variam por conta no portal — **sempre** confirme o `id` exato pelo campo `descricao` em `caixaAtual.categoriasAtivas` (os IDs abaixo são meramente ilustrativos):

| Origem no extrato / guia | `descricao` no Caixa | `id_conta_usuario` (exemplo) | Sinal `valor` | `id_vinculo` |
|---|---|---|---|---|
| Recebimento de cliente | `Recebimento de Clientes` | `1000000000000001` | `+` | `null` |
| TFE / Taxa Municipal | `Taxas Municipais (TFE, Fundo de Combate a Pobreza)` | `1000000000000002` | `-` | `null` |
| Simples Nacional / DAS | `Impostos - Simples Nacional (DAS)` | `1000000000000003` | `-` | `null` |
| DARF Unificado — cód. `1099` | `Impostos - INSS (GPS)` | `1000000000000004` | `-` | `null` |
| DARF Unificado — cód. `0561` | `Impostos - IRRF` | `1000000000000005` | `-` | `id` da guia (`caixaAtual.guiasImposto`) da competência, ou `"0"` (`SEM GUIA`) |
| PIX ao sócio — Pró-labore | `Sócios - Pró-labore` | `1000000000000006` | `-` | `null` |
| PIX ao sócio — Lucros | `Sócios - Distribuição de Lucros Antecipados` | `1000000000000007` | `-` | `id` do sócio (`caixaAtual.socios`) |

---

## Passo 5 — Confirmar com o Usuário Antes de Qualquer Mutação

Antes de chamar `create_or_update_cash_entry` ou `delete_cash_entry`, apresente um resumo claro ao usuário com **data, valor, descrição, categoria e vínculo (`SOCIO` / `GUIA_IMPOSTO`)** — incluindo a composição do DARF lida no PDF e o valor oficial de pró-labore — e aguarde confirmação explícita, especialmente quando:
- Houver dupla contagem de pró-labore entre meses vizinhos (`M-1`, `M`, `M+1`).
- Precisar dividir um único PIX em pró-labore + distribuição de lucros.
- Encontrar lançamentos antigos sem lastro identificável no extrato nem na folha (pergunte a origem antes de excluir ou mover).

---

## Passo 6 — Executar Mutações e Auditar Fechamento

1. **Aplicar os lançamentos aprovados:**
   - **Criar:** `create_or_update_cash_entry({ ano, mes, dia, valor, descricao, id_conta_usuario, id_vinculo })` (lembre-se: `valor` positivo para entrada, negativo para pagamento).
   - **Retificar/dividir lançamento errado ou remover duplicidade:** chame `delete_cash_entry({ ano, mes, id_lancamento })` e recrie os lançamentos corretos com `create_or_update_cash_entry`.
2. **Fechamento obrigatório:** reconsulte `get_cash_entries({ ano, mes, include_categories: false })`, ignore itens com `confirmadoViaSistema === true` e valide matematicamente:
   - Total de **entradas** do Caixa = total de entradas do extrato.
   - Total de **saídas ao sócio** (`Pró-labore` + `Distribuição de Lucros Antecipados`) = total de PIX ao sócio no extrato.
   - Cada **imposto** = 1:1 com sua guia oficial (soma das partes do DARF = valor total do boleto/PDF).
3. Reporte o fechamento final ao usuário destacando a conferência do pró-labore oficial e da composição do(s) DARF(s).
