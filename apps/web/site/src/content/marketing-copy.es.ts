import type { MarketingCopy } from './marketing-copy';

export const spanishMarketingCopy: MarketingCopy = {
  skip: 'Ir al contenido',
  home: 'Inicio',
  navigationLabel: 'Navegación principal',
  navigation: ['Presupuesto y planes', 'Cómo funciona', 'Tu privacidad'],
  signIn: 'Entrar',
  start: 'Crear mi bóveda',
  explore: 'Ver cómo funciona',
  agentPrivacy: 'Tu agente ve los datos que le compartes. Su proveedor los procesa con sus propias reglas.',
  heroNote: 'Funciona con agentes compatibles con MCP, como Claude o Codex. No pedimos la contraseña de tu banco.',
  preview: {
    label: 'Ejemplo ilustrativo · MXN',
    space: 'Mi espacio',
    period: 'Este periodo',
    remaining: 'Por gastar del presupuesto',
    planned: 'Planeado',
    spent: 'Gastado',
    categories: ['Despensa', 'Hogar', 'Gustos personales'],
  },
  product: {
    eyebrow: 'Finanzas personales',
    title: 'Planes para el próximo mes',
    body: 'Usa tus ingresos y gastos registrados para decidir cuánto gastar, qué deuda pagar primero y cuánto ahorrar.',
    cards: [
      {
        title: 'Presupuesto del próximo mes',
        body: 'Parte de tus gastos anteriores. Revisa qué meses respaldan el cálculo y ajusta los montos antes de aprobar el plan.',
        tag: 'Montos por categoría',
      },
      {
        title: 'Plan para pagar tus deudas',
        body: 'Elige cuánto puedes pagar al mes y revisa qué tarjeta o préstamo va primero y cuándo liquidarías tus deudas.',
        tag: 'Calendario de pagos',
      },
      {
        title: 'Plan de ahorro',
        body: 'Calcula cuánto puedes apartar para tus metas después de cubrir tus gastos y los pagos de deuda previstos.',
        tag: 'Aportaciones por meta',
      },
    ],
  },
  steps: {
    eyebrow: 'Desde tu bóveda cifrada',
    title: 'Cómo funciona',
    items: [
      {
        title: 'Crea tu bóveda',
        body: 'Crea tu bóveda en Nive y guarda tu clave de recuperación antes de agregar tus cuentas.',
      },
      {
        title: 'Vincula tu agente',
        body: 'Configura el comando nive, vincúlalo a tu bóveda desde la web y agrega Nive como servidor MCP en tu agente.',
      },
      {
        title: 'Comparte tus archivos y revisa',
        body: 'Dale a tu agente los CSV del banco y los XML de tus CFDI. Revisa qué movimientos propone guardar antes de aprobar la importación.',
      },
    ],
  },
  privacy: {
    eyebrow: 'Acceso del agente',
    title: 'Tú apruebas cada plan',
    body: 'Tu agente puede leer tus cuentas y preparar importaciones y planes. Si rechazas una propuesta, tus movimientos y planes quedan igual. Algunas acciones individuales se guardan al momento. Para cortar el acceso del agente, bloquea su bóveda en la terminal o revoca su dispositivo desde la web.',
    recovery: 'Guarda tu clave de recuperación',
    recoveryBody:
      'Guarda una copia en un lugar seguro. Si pierdes la clave y ya no puedes abrir la bóveda desde ningún dispositivo, restablecer tu contraseña no te devolverá el acceso a tus datos financieros.',
    link: 'Lee la guía para empezar',
  },
  family: {
    eyebrow: 'Finanzas del hogar',
    title: 'Compartan los gastos del hogar',
    body: 'Crea un espacio aparte para los gastos de casa. Quien se una tendrá acceso al espacio del hogar que compartes.',
    points: [
      'Bóvedas personales y del hogar separadas',
      'Gastos del hogar por integrante',
      'Aportaciones visibles para el hogar',
    ],
  },
  faq: {
    title: 'Preguntas frecuentes',
    items: [
      {
        question: '¿Nive se conecta a mi banco?',
        answer:
          'No. Descarga tu estado de cuenta en CSV y compártelo con tu agente. Nive no te pide tu contraseña bancaria. El importador web acepta CSV y XML de CFDI 4.0 y no admite PDF.',
      },
      {
        question: '¿Necesito saber programar?',
        answer:
          'No. Configura el comando nive en la terminal y agrega Nive como servidor MCP en tu agente. Puedes revisar los planes en el cliente si admite la aprobación o en la terminal.',
      },
      {
        question: '¿Un plan propuesto cambia mis saldos?',
        answer:
          'No. Un presupuesto o un plan de deudas o de ahorro organiza lo que piensas hacer. Tus saldos cambian cuando registras movimientos o apruebas una importación que los registra.',
      },
      {
        question: '¿Qué pasa si pierdo mi clave de recuperación?',
        answer:
          'Si todavía puedes abrir la bóveda en algún dispositivo, genera una clave nueva ahí. Si también pierdes acceso a tus dispositivos, cambiar tu contraseña no te devolverá el acceso a la bóveda.',
      },
      {
        question: '¿Necesito crear un espacio del hogar?',
        answer: 'No. Puedes usar solo tu bóveda personal y crear el espacio del hogar cuando quieras compartir gastos.',
      },
    ],
  },
  closing: {
    title: 'Arma tu primer presupuesto con tu agente hoy',
    body: 'Ten a la mano el CSV de tu banco.',
  },
  footer: {
    line: 'Finanzas personales y del hogar',
    help: 'Guía para empezar',
    note: 'Nive organiza tus cuentas y te ayuda a planear. No guarda ni mueve tu dinero.',
  },
};
