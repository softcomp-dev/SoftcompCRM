---
impacto: nada_mudou
secao: corrigido
titulo: Conectar o WhatsApp voltou a mostrar o QR Code
---

Ao conectar um número novo, a janela ficava em "Preparando o código…" e o QR Code nunca
aparecia. A causa era a versão do WAHA que vinha com o CRM: o WhatsApp passou a recusar
a versão do WhatsApp Web que ela anunciava, e a conexão ficava tentando sem parar.

O CRM passa a usar o WAHA 2026.11.1. A atualização troca a versão sozinha em quem ainda
estava com a versão padrão anterior, sem editar nada à mão. Quem escolheu outra versão
do WAHA (o WAHA Plus, por exemplo) continua com a que escolheu.
