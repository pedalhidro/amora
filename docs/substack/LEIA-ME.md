# Rascunhos para o Substack (pedalhidro.substack.com)

Quatro posts prontos para colar e editar. Os dados foram lidos em 28 de novembro de 2026.

Cada arquivo começa com um bloco de quatro linhas (Título, Título SEO, Descrição SEO, Subtítulo). Esse bloco não faz parte do texto: os valores vão nos campos de título, subtítulo e SEO do post no Substack. O corpo usa listas em vez de tabelas, porque o editor do Substack pode não aceitar tabela.

## Ordem sugerida

1. `1-levabici-onibus-bicicleta.md`: o plano pede este primeiro, e é o que tem a lista mais completa.
2. `2-busao-bici-transporte-sao-paulo.md`: o Search Console mostrou o Bici Busão Sampa como desconhecido do Google; este post dá a ele um link de fora do wiki.
3. `3-amora-hidrografia-rotas.md`
4. `4-camera-topografica-relevo.md`

## Links que só funcionam depois de colar os rascunhos do wiki

- `https://pedalhidrografi.co/wiki/Leva_Bici` (post 1)
- `https://bicisampa.info/wiki/Bici_Busão_Sampa` (post 2)
- `https://pedalhidrografi.co/wiki/Amora` (post 3)

Os rascunhos dessas páginas estão em `docs/wiki/aplicativos/`. O link `https://pedalhidrografi.co/wiki/Camera_Topográfica` (post 4) já funciona, mas a página ainda é a de uma linha.

## Lacunas marcadas com [DANILO: …]

Post 1
- Abertura: uma história curta de rodoviária, de alguém do coletivo.

Post 2
- Abertura: um pedal do coletivo que terminou no trem.
- Seção do planejador de viagens: manter ou cortar, conforme a maturidade do planejador.

Post 3
- Por que seguir a água muda o jeito de ver a cidade.
- A origem do mapa de 1850 (autor, acervo, quem georreferenciou) e o que dá para ver nele. Nenhuma fonte do coletivo que eu li diz isso.
- Uma rota boa para quem nunca foi num pedal hidrográfico.

Post 4
- Uma imagem da Câmera sobre um lugar conhecido, com uma frase.

## De onde saiu cada número

- Post 1: calculado por script a partir de `https://levabici.pedalhidrografi.co/data/reviews.ttl` (117 avaliações, 58 empresas; a mais recente de 25/11/2026). As 58 notas e contagens batem com a lista que o próprio site publica em `/llms.txt`. A ordem da lista é a do site.
- Post 2: `public/data/rail-lines.json`, `bike-buses.json` e `emtu-seletivo.json` do repositório do Bici Busão Sampa, mais as seções "Regras usadas", "Quais ônibus aparecem" e "Fontes" do README.
- Post 3: páginas do wiki (O que é o Pedal Hidrográfico, Cartografia de hidrografia, Quilojaules, Telhas, Como preparar passeios) e as páginas em Markdown do Amora (home, Memória, PH 1, PH 107, PH 113, PH 115 e as rotas salvas ligadas a eles).
- Post 4: `README.md` e `web/llms.txt` do repositório da Câmera Topográfica. Cada endereço de telha foi testado em produção com uma telha concreta.

## Para conferir antes de publicar

- As faixas de quilojaules do post 3 seguem o wiki ("OK", "Fritasso"). O Amora mostra "Ok" e "Frito". Escolha uma grafia.
- No post 1, a lista envelhece: o ranking vivo é `https://levabici.pedalhidrografi.co/onibus`. Vale atualizar os números no dia de publicar.
- No post 2, as regras de bicicleta mudam. As páginas das operadoras estão no fim do texto.
- No post 4, os passos do QGIS não foram testados num QGIS de verdade.
