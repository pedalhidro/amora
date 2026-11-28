Título: Relevo em paleta cíclica: veja morros e vales de qualquer lugar e leve para o QGIS
Título SEO: Mapa de relevo em paleta cíclica: tiles XYZ para QGIS
Descrição SEO: A Câmera Topográfica mostra o relevo em paleta cíclica com realce de declividade. Veja como funciona e copie os endereços de telhas XYZ para o QGIS.
Subtítulo: Como a Câmera Topográfica pinta a elevação, e endereços de telhas prontos para copiar

Um mapa de ruas não mostra onde fica o vale, a crista ou a várzea. A [Câmera Topográfica](https://cameratopo.pedalhidrografi.co/) é um mapa de relevo do Pedal Hidrográfico feito para isso: a elevação vira cor, e a declividade escurece as encostas.

Ela cobre o mundo todo, roda no navegador e também serve as imagens como telhas XYZ, para usar no QGIS e em outros programas.

[DANILO: uma imagem da Câmera sobre um lugar conhecido, com uma frase sobre o que ela revela ali.]

## Como a cor funciona

- **A elevação vira cor** pela paleta cmocean.phase, que é cíclica e perceptual. Cíclica quer dizer que o fim da paleta emenda no começo.
- **A paleta pode se repetir** várias vezes dentro da faixa de altitude. Cada repetição funciona como um contorno colorido.
- **A declividade multiplica a cor** por um realce que vai do branco ao preto: quanto mais íngreme a encosta, mais escura.

## De onde vem a elevação

- **FABDEM**: global, cerca de 30 metros de resolução.
- **DEM de São Paulo**: cerca de 5 metros de resolução.
- **FABDEM pelo Google Earth Engine**: é a fonte padrão no aplicativo.

Fora da cobertura da fonte escolhida, a telha sai transparente.

## No aplicativo

Abra a [Câmera Topográfica](https://cameratopo.pedalhidrografi.co/), navegue até o lugar e ajuste elevação mínima e máxima, declive máximo, gama, número de ciclos e opacidade. Com a faixa automática ligada, os valores acompanham o que está na tela.

Também dá para ligar camadas de contexto do Earth Engine, como MapBiomas, luzes noturnas e rios, desenhar com medidas de comprimento e área, e girar o mapa.

Toda a configuração fica no endereço da página, então qualquer vista é um link que pode ser compartilhado.

## Endereços de telhas para copiar

O padrão é XYZ. Estes endereços estavam funcionando em 28 de novembro de 2026.

Relevo com os valores padrão:

`https://cameratopo.pedalhidrografi.co/{z}/{x}/{y}.png`

FABDEM com a paleta repetida quatro vezes:

`https://cameratopo.pedalhidrografi.co/{z}/{x}/{y}.png?dem=fabdem&cycles=4`

São Paulo em 5 metros, com a paleta repetida quatro vezes entre 700 e 1100 metros:

`https://cameratopo.pedalhidrografi.co/{z}/{x}/{y}.png?dem=sp&elevMin=700&elevMax=1100&cycles=4`

FABDEM entre o nível do mar e 1200 metros, com três ciclos:

`https://cameratopo.pedalhidrografi.co/{z}/{x}/{y}.png?dem=fabdem&elevMin=0&elevMax=1200&cycles=3`

FABDEM entre o nível do mar e 2000 metros, com cinco ciclos, para ver de longe:

`https://cameratopo.pedalhidrografi.co/{z}/{x}/{y}.png?dem=fabdem&elevMin=0&elevMax=2000&cycles=5`

Os parâmetros:

- `dem`: a fonte da elevação. `fabdem`, `sp` ou `ee` (o FABDEM renderizado pelo Google Earth Engine).
- `elevMin` e `elevMax`: a elevação, em metros, no começo e no fim da paleta.
- `slopeMax`: a declividade, em metro por metro, que satura em preto.
- `slopeGamma`: o gama do realce de declividade. O padrão é 1,2.
- `cycles`: quantas vezes a paleta se repete na faixa, de 1 a 16.

Um cuidado: quando `elevMin`, `elevMax` e `slopeMax` não são informados, o servidor usa valores calculados sobre a Região Metropolitana de São Paulo. Para outras regiões, informe a faixa de elevação do lugar.

O jeito mais fácil de acertar é pelo aplicativo: ajuste a vista até ficar boa e use o botão "Copiar URL telhas (Topocor)". Ele entrega o endereço já com os números daquela vista.

## No QGIS

1. No painel Navegador, clique com o botão direito em "XYZ Tiles".
2. Escolha "Nova conexão".
3. Dê um nome e cole um dos endereços acima no campo de URL.
4. Confirme e dê um duplo clique na nova conexão para adicioná-la ao mapa.

Quem quiser renderizar o próprio mapa topográfico, a partir do modelo de elevação, tem um passo a passo em [Como renderizar mapas topográficos no QGIS](https://pedalhidrografi.co/wiki/Como_renderizar_mapas_topogr%C3%A1ficos_no_QGIS).

## No celular, no ciclocomputador e nos aplicativos de rota

O wiki do Pedal Hidrográfico tem tutoriais para cada caso:

- [Como usar mapas no celular](https://pedalhidrografi.co/wiki/Como_usar_mapas_no_celular)
- [Como usar mapas personalizados nos aplicativos de rotas no computador](https://pedalhidrografi.co/wiki/Como_usar_mapas_personalizados_nos_aplicativos_de_rotas_no_computador)
- [Como usar mapas personalizados em relógios e ciclocomputadores da Garmin](https://pedalhidrografi.co/wiki/Como_usar_mapas_personalizados_em_rel%C3%B3gios_e_ciclocomputadores_da_Garmin)

## Créditos e licenças

- A elevação global vem do FABDEM, de Hawker e Neal, da Universidade de Bristol, sob a licença CC BY-NC-SA 4.0. Ela não permite uso comercial.
- O mapa base é do OpenStreetMap.
- O código da Câmera Topográfica é livre, sob a AGPL-3.0, em [github.com/pedalhidro/cameratopo](https://github.com/pedalhidro/cameratopo).

## Para saber mais

- [Câmera Topográfica](https://cameratopo.pedalhidrografi.co/), o aplicativo
- [Documentação das telhas](https://cameratopo.pedalhidrografi.co/docs), com todos os parâmetros
- [Câmera Topográfica no wiki do Pedal Hidrográfico](https://pedalhidrografi.co/wiki/Camera_Topográfica)
- [Amora](https://amora.pedalhidrografi.co/), o mapa dos passeios do coletivo, que usa a Câmera Topográfica como camada
