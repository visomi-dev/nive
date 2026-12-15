// Pending legal review. Verify product usage and app settings against VIS-208,
// and the personal runtime and MCP controls against VIS-209 before publication.
export const privacyPageCopy = {
  en: {
    title: 'How Nive uses telemetry',
    description: 'What telemetry Nive uses and how you can change your choices.',
    server: {
      heading: 'Server operational telemetry',
      paragraphs: [
        'Nive collects operational telemetry without asking for consent. We record fixed operation names, outcomes, durations, and service health. We record errors using fixed outcomes and omit the original messages. These records are not linked to a person.',
        'Nive stores server and browser diagnostic traces on its private infrastructure on Railway. Jaeger has no public domain. Traces expire after 48 hours.',
      ],
    },
    consent: {
      heading: 'Telemetry you choose to share',
      paragraphs: [
        'With your consent, browser diagnostics include performance timings, sign-in and vault outcomes, and predefined error categories.',
        'We count visits by page category and language. We store daily totals in Nive’s private PostgreSQL database on Railway. When we count a new visit, we remove totals for dates at least 90 days earlier, using UTC.',
        'With your consent, we record which feature you open or finish. Each feature has a fixed category.',
        'Your choice is saved in each browser and is not linked to your account. Global Privacy Control (GPC) and Do Not Track (DNT) override a saved acceptance.',
        'Telemetry for the personal runtime and MCP is a separate opt-in. Sharing starts off.',
      ],
    },
    excluded: {
      heading: 'What telemetry never includes',
      paragraphs: [
        'Telemetry never includes vault contents, amounts, merchants, imported files or their contents, household data, identity information, secrets, or conversations with your agent.',
      ],
    },
    appSettings:
      'In the app, the Privacy link opens this page. When the app’s telemetry settings are available, you can also manage your browser choice under Settings → Privacy.',
    runtimeSettings: 'Use these commands to manage telemetry for the personal runtime and MCP when it is available.',
    enable: 'Turns sharing on.',
    disable: 'Turns sharing off.',
    status: 'Shows the current setting.',
    doNotTrack: 'Turns off sharing for the personal runtime and MCP.',
  },
  es: {
    title: 'Cómo usa Nive la telemetría',
    description: 'Qué telemetría usa Nive y cómo puedes cambiar tus preferencias.',
    server: {
      heading: 'Telemetría operativa del servidor',
      paragraphs: [
        'Nive recopila telemetría operativa sin pedir tu consentimiento. Registramos nombres fijos de operaciones, resultados, duraciones y el estado de los servicios. Registramos los errores con resultados predefinidos y omitimos sus mensajes originales. Estos registros no se vinculan con ninguna persona.',
        'Nive guarda las trazas del servidor y del diagnóstico del navegador en su infraestructura privada en Railway. Jaeger no tiene un dominio público. Las trazas caducan después de 48 horas.',
      ],
    },
    consent: {
      heading: 'Telemetría que decides compartir',
      paragraphs: [
        'Con tu consentimiento, el diagnóstico del navegador incluye mediciones de rendimiento, resultados de inicio de sesión y de la bóveda, y categorías de error predefinidas.',
        'Contamos las visitas por categoría de página e idioma. Guardamos los totales diarios en la base de datos privada de PostgreSQL de Nive en Railway. Al contar una nueva visita, eliminamos los totales de fechas de hace 90 días o más, según el calendario UTC.',
        'Con tu consentimiento, registramos qué función abres o terminas de usar. Cada función tiene una categoría fija.',
        'Tu decisión se guarda en cada navegador y no se vincula con tu cuenta. El Control Global de Privacidad (GPC) y No rastrear (DNT) tienen prioridad sobre una aceptación guardada.',
        'La telemetría del runtime personal y MCP se activa por separado. El envío está desactivado de forma predeterminada.',
      ],
    },
    excluded: {
      heading: 'Qué nunca incluye la telemetría',
      paragraphs: [
        'La telemetría nunca incluye el contenido de tu bóveda, montos, comercios, archivos importados ni su contenido, datos del hogar, datos de identidad, secretos ni conversaciones con tu agente.',
      ],
    },
    appSettings:
      'En la app, el enlace Privacidad abre esta página. Cuando los ajustes de telemetría estén disponibles en la app, también podrás cambiar la preferencia de tu navegador en Ajustes → Privacidad.',
    runtimeSettings:
      'Usa estos comandos para administrar la telemetría del runtime personal y MCP cuando esté disponible.',
    enable: 'Activa el envío.',
    disable: 'Desactiva el envío.',
    status: 'Muestra la configuración actual.',
    doNotTrack: 'Desactiva el envío del runtime personal y MCP.',
  },
} as const;
