import type { MarketingCopy } from './marketing-copy';

export const spanishMarketingCopy: MarketingCopy = {
  skip: 'Ir al contenido',
  home: 'Inicio',
  navigationLabel: 'Navegación principal',
  navigation: ['Cómo te ayuda', 'Cómo empiezas', 'Tus datos'],
  signIn: 'Entrar',
  start: 'Crear mi cuenta',
  heroAction: 'Hacer mi plan gratis',
  heroNote: 'No pedimos la contraseña de tu banco.',
  preview: {
    label: 'Ejemplo ilustrativo',
    period: 'Tu quincena',
    categories: ['Gastos', 'Deudas', 'Ahorro'],
  },
  product: {
    title: 'Sabe cómo vas antes de gastar',
    body: 'Nive parte de lo que gastaste los meses pasados y te ayuda a decidir cuánto gastar, qué deuda pagar primero y cuánto apartar.',
    cards: [
      {
        tag: 'Cuánto te queda',
        title: 'Tu presupuesto por quincena',
        body: 'Ajusta los montos, apruébalo y ve cuánto te queda en cada categoría. Si te pasas, Nive te dice por cuánto.',
      },
      {
        tag: 'Deudas',
        title: 'Un plan para salir de deudas',
        body: 'Di cuánto puedes pagar al mes y ve qué tarjeta o préstamo pagar primero y cuándo terminarías.',
      },
      {
        tag: 'Ahorro',
        title: 'Ahorro con fecha',
        body: 'Elige una meta y una fecha, y Nive calcula cuánto apartar cada mes después de tus gastos y tus pagos.',
      },
    ],
  },
  steps: {
    title: 'Tu primer presupuesto en tres pasos',
    items: [
      {
        title: 'Crea tu cuenta',
        body: 'Entra con tu huella o tu rostro y guarda tu clave de recuperación: 6 palabras que solo tú tienes.',
      },
      {
        title: 'Trae tus movimientos',
        body: 'Descarga el estado de cuenta de tu banco y súbelo, o dáselo a tu asistente de IA. También puedes empezar escribiendo tus montos.',
      },
      {
        title: 'Aprueba tu plan',
        body: 'Revisa el presupuesto que te propone Nive, ajusta lo que quieras y apruébalo cuando esté listo.',
      },
    ],
  },
  assistant: {
    eyebrow: 'Opcional',
    title: 'Deja el trabajo pesado a tu asistente de IA',
    body: 'Si usas un asistente de IA, conéctalo a Nive. Lee tus estados de cuenta y tus facturas, te propone tu presupuesto y tus planes, y tú los apruebas.',
    points: [
      'Tú decides qué archivos le compartes.',
      'Los planes y los cambios grandes los apruebas tú.',
      'Le quitas el acceso cuando quieras desde la web.',
    ],
    note: 'Tu asistente ve lo que le compartes, y su proveedor lo trata con sus propias reglas. Los gastos del día a día los puede registrar sin preguntarte.',
    link: 'Cómo conectar tu asistente',
  },
  family: {
    eyebrow: 'Hogar',
    title: 'Cuentas claras en casa',
    body: 'Crea un espacio para los gastos de la casa e invita a quien vive contigo. Cada quien ve lo que pagó y lo que aportó, y tus finanzas personales siguen siendo solo tuyas.',
    points: [
      'Gastos compartidos y aportaciones por persona',
      'Gastos fijos de cada mes, como la renta o el internet',
      'Tus cuentas personales no se comparten',
    ],
  },
  privacy: {
    eyebrow: 'Tus datos',
    title: 'Tus números son solo tuyos',
    body: 'Tus datos viven en tu bóveda: un espacio cifrado que solo tú puedes abrir. Nosotros no podemos verlos.',
    points: [
      'No pedimos la contraseña de tu banco.',
      'Nive no guarda ni mueve tu dinero.',
      'Guarda bien tu clave de recuperación: si la pierdes junto con tus dispositivos, nadie puede recuperar tus datos, ni nosotros.',
    ],
    link: 'Lee cómo cuidamos tus datos',
  },
  faq: {
    title: 'Preguntas frecuentes',
    items: [
      {
        question: '¿Cuánto cuesta?',
        answer: 'Nive es gratis.',
      },
      {
        question: '¿Nive se conecta a mi banco?',
        answer:
          'No. Descargas tu estado de cuenta en CSV desde tu banco y lo subes a Nive o se lo das a tu asistente de IA. Nunca te pedimos la contraseña de tu banco. Por ahora no leemos PDF.',
      },
      {
        question: '¿Necesito un asistente de IA?',
        answer:
          'No. Puedes armar tu presupuesto y subir tus estados de cuenta desde la web. El asistente es opcional y te ahorra trabajo.',
      },
      {
        question: '¿Necesito saber programar?',
        answer:
          'No para usar Nive en la web. Para conectar tu asistente de IA hay que instalar Nive en tu computadora, y la guía te lleva paso a paso.',
      },
      {
        question: '¿Puedo hacer mi presupuesto por quincena?',
        answer: 'Sí. Elige si tu presupuesto es por semana, quincena o mes.',
      },
      {
        question: '¿Nive mueve mi dinero?',
        answer:
          'No. Un presupuesto o un plan solo organiza lo que piensas hacer. Tus saldos cambian cuando registras un movimiento o apruebas una importación.',
      },
      {
        question: '¿Qué pasa si pierdo mi clave de recuperación?',
        answer:
          'Si todavía entras desde algún dispositivo, crea una clave nueva ahí. Si pierdes la clave y también tus dispositivos, no podremos recuperar tus datos, ni cambiando tu contraseña.',
      },
      {
        question: '¿Puedo compartir gastos con mi pareja o mi familia?',
        answer: 'Sí, con el Hogar. Es opcional y tus cuentas personales no se comparten.',
      },
    ],
  },
  closing: {
    title: 'Empieza con tu próxima quincena',
    body: 'Ten a la mano el estado de cuenta de tu banco. Si no lo tienes, puedes empezar escribiendo tus montos.',
  },
  footer: {
    line: 'Presupuesto, deudas y ahorro para tu día a día.',
    help: 'Guía para empezar',
    developers: 'Para desarrolladores',
    privacy: 'Privacidad',
    terms: 'Términos',
    note: 'Nive organiza tus cuentas y te ayuda a planear. No guarda ni mueve tu dinero.',
  },
  consent: {
    invitation: '¿Nos compartes datos de tus visitas y de errores para mejorar este sitio?',
    accept: 'Sí, compartir',
    reject: 'No, gracias',
    purposeLink: 'Qué datos usamos',
  },
};
