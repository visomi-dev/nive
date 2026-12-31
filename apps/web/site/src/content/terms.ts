// Draft pending legal review. Resolve the legal placeholders before publication.
export const termsPageCopy = {
  en: {
    title: 'Terms and Conditions',
    description: 'Terms for using Nive and its encrypted personal-finance workspace.',
    sections: [
      {
        heading: 'The service',
        body: 'Nive is a local-first app for organizing personal finances. You can use it to track transactions, make budgets, and plan savings or debt payments. These terms cover the app and its related online services. The service provider is [PENDING: legal entity]. The effective date is [PENDING: effective date].',
      },
      {
        heading: 'Your account',
        body: 'Some features require an account. Use accurate account details and keep your sign-in credentials and authorized devices secure. Contact us if you suspect unauthorized access.',
      },
      {
        heading: 'Acceptable use',
        body: 'Use Nive lawfully. Only add information you have permission to use or share. Do not impersonate others, access another account without permission, or interfere with the service or its security.',
      },
      {
        heading: 'Your data and encrypted vault',
        body: 'Your financial records remain yours. The vault encrypts your records on your device before syncing. Our servers store those records encrypted and don’t have the keys to open them. We see account and usage data, such as your email address, when you save changes, and the size of your vault. When you sync your personal vault, we record whether your device or local runtime can read the assistant job key format. Nive stores an encrypted recovery copy that only your words can open. Keep your 12 words. Nive can’t recover them for you. If you lose your 12 words and every device, no one can recover your data, including Nive. Keep a copy of the records you need. An account password reset does not recover your vault.',
      },
      {
        heading: 'No financial advice',
        body: 'Nive provides tools to help you organize information and explore plans. It does not provide financial, investment, tax, or legal advice. Review calculations and imported records before relying on them. You make your own financial decisions.',
      },
      {
        heading: 'Availability and changes',
        body: 'Online features may be interrupted for maintenance, security updates, or service issues. We may change features or these terms. Notice for material changes follows [PENDING: notice process and timing].',
      },
      {
        heading: 'Limits of liability',
        body: 'Any limitations apply only to the extent permitted by applicable law. These terms do not limit rights or remedies that cannot be waived. The scope of any exclusions and any liability cap are [PENDING: liability limits].',
      },
      {
        heading: 'Ending use or access',
        body: 'You can stop using Nive at any time. Before closing your account, keep a copy of the records and recovery material you need. The process for account closure and suspension or termination of access is [PENDING: termination and account closure process].',
      },
      {
        heading: 'Governing law and contact',
        body: {
          beforeContact:
            'These terms are governed by the law of [PENDING: jurisdiction], subject to any mandatory protections that apply to you. For questions about the service or these terms, contact [PENDING: legal entity] at ',
          afterContact: '.',
        },
      },
    ],
  },
  es: {
    title: 'Términos y Condiciones',
    description: 'Términos de uso de Nive y de su espacio cifrado para finanzas personales.',
    sections: [
      {
        heading: 'El servicio',
        body: 'Nive es una app para organizar tus finanzas personales. Funciona principalmente en tu dispositivo. Puedes usarla para registrar movimientos, hacer presupuestos y planear el ahorro o el pago de deudas. Estos términos cubren la app y sus servicios en línea. El servicio lo presta [PENDING: legal entity]. La fecha de entrada en vigor es [PENDING: effective date].',
      },
      {
        heading: 'Tu cuenta',
        body: 'Algunas funciones requieren una cuenta. Usa datos correctos y protege tus credenciales y dispositivos autorizados. Avísanos si sospechas que alguien accedió a tu cuenta sin permiso.',
      },
      {
        heading: 'Uso aceptable',
        body: 'Usa Nive de forma lícita. Agrega solo información que tengas permiso de usar o compartir. No suplantes a otras personas, no accedas a cuentas ajenas sin permiso ni interfieras con el servicio o su seguridad.',
      },
      {
        heading: 'Tus datos y tu bóveda cifrada',
        body: 'Tus registros financieros te pertenecen. La bóveda cifra tus datos financieros en tu dispositivo antes de sincronizarlos. Nuestros servidores guardan esos datos cifrados y no tienen las llaves para abrirlos. Vemos datos de cuenta y de uso, como tu correo, cuándo guardas cambios y el tamaño de tu bóveda. Al sincronizar tu bóveda personal, registramos si tu dispositivo o la herramienta local pueden leer el formato de las llaves de las tareas de tu asistente de IA. Nive guarda una copia de recuperación cifrada que solo puedes abrir con tus palabras. Conserva tus 12 palabras. Nive no puede recuperarlas. Si pierdes tus 12 palabras y todos tus dispositivos, nadie puede recuperar tus datos. Guarda una copia de los registros que necesites. Restablecer la contraseña de tu cuenta no recupera tu bóveda.',
      },
      {
        heading: 'Sin asesoría financiera',
        body: 'Nive ofrece herramientas para organizar información y explorar planes. No ofrece asesoría financiera, de inversión, fiscal ni legal. Revisa los cálculos y registros importados antes de usarlos. Tú tomas tus decisiones financieras.',
      },
      {
        heading: 'Disponibilidad y cambios',
        body: 'Las funciones en línea pueden interrumpirse por mantenimiento, actualizaciones de seguridad o fallas del servicio. Podemos cambiar las funciones o estos términos. Los cambios importantes se notifican según [PENDING: notice process and timing].',
      },
      {
        heading: 'Límites de responsabilidad',
        body: 'Cualquier límite aplica solo en la medida permitida por la ley aplicable. Estos términos no limitan los derechos ni los recursos irrenunciables. El alcance de las exclusiones y cualquier tope de responsabilidad están por definirse en [PENDING: liability limits].',
      },
      {
        heading: 'Fin del uso o del acceso',
        body: 'Puedes dejar de usar Nive en cualquier momento. Antes de cerrar tu cuenta, conserva una copia de los registros y del material de recuperación que necesites. El proceso de cierre de cuenta, suspensión o terminación del acceso será [PENDING: termination and account closure process].',
      },
      {
        heading: 'Ley aplicable y contacto',
        body: {
          beforeContact:
            'Estos términos se rigen por la ley de [PENDING: jurisdiction], sin perjuicio de las protecciones obligatorias que te correspondan. Si tienes preguntas sobre el servicio o estos términos, comunícate con [PENDING: legal entity] en ',
          afterContact: '.',
        },
      },
    ],
  },
} as const;
