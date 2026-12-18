import { browserPrivacyCopy } from '@visomi-stack/web-shared-observability';

// Draft pending legal review.
export const privacyPageCopy = {
  en: {
    title: browserPrivacyCopy.en.privacyPolicy,
    description: 'What Nive’s servers see and how you can change your telemetry choices.',
    vaultMetadata: {
      heading: 'What our servers see',
      paragraphs: [
        'We see your account email and the email addresses of people you invite to a household. We also see when you sync changes and the size of your vault.',
        'Older households may still have member and invitee display names on our servers while those names move into the encrypted vault.',
      ],
    },
    server: {
      heading: 'Server operational telemetry',
      paragraphs: [
        'Nive collects operational telemetry without asking for consent. We record fixed operation names, outcomes, durations, and service health. We record errors using fixed outcomes and omit the original messages. These records are not linked to a person.',
        'Nive stores server, public-site browser, and runtime traces on its private infrastructure on Railway. Jaeger has no public domain. Traces expire after 48 hours.',
      ],
    },
    consent: {
      heading: 'Telemetry you choose to share',
      paragraphs: [
        'With your consent, the public site sends performance timings and predefined error categories.',
        'We count visits by page category and language. We store daily totals in Nive’s private PostgreSQL database on Railway. When we count a new visit, we remove totals for dates at least 90 days earlier, using UTC.',
        'We also record a page-open event for the public pages we count.',
        'Your choice is saved in each browser and is not linked to your account. Global Privacy Control (GPC) and Do Not Track (DNT) override a saved acceptance.',
        'Telemetry for the Nive runtime and MCP is a separate opt-in. Sharing starts off. It includes the command or tool name, outcome, and duration.',
      ],
    },
    excluded: {
      heading: 'What telemetry never includes',
      paragraphs: [
        'Telemetry never includes vault contents, amounts, merchants, imported files or their contents, household data, identity information, secrets, or conversations with your agent.',
      ],
    },
    browserSettings: 'Use the controls below to change what this browser shares on the public site.',
    runtimeSettings: 'Use these commands to manage telemetry for the Nive runtime and MCP.',
    enable: 'Turns sharing on.',
    disable: 'Turns sharing off.',
    status: 'Shows the current setting.',
    doNotTrack: 'Turns off sharing for the Nive runtime and MCP.',
  },
  es: {
    title: browserPrivacyCopy.es.privacyPolicy,
    description: 'Qué ven los servidores de Nive y cómo puedes cambiar tus preferencias de telemetría.',
    vaultMetadata: {
      heading: 'Qué ven nuestros servidores',
      paragraphs: [
        'Vemos el correo de tu cuenta y los correos de las personas que invitas a un hogar. También vemos cuándo sincronizas cambios y el tamaño de tu bóveda.',
        'Los hogares de versiones anteriores pueden tener nombres de integrantes e invitados en el servidor mientras se trasladan a la bóveda cifrada.',
      ],
    },
    server: {
      heading: 'Telemetría operativa del servidor',
      paragraphs: [
        'Nive recopila telemetría operativa sin pedir tu consentimiento. Registramos nombres fijos de operaciones, resultados, duraciones y el estado de los servicios. Registramos los errores con resultados predefinidos y omitimos sus mensajes originales. Estos registros no se vinculan con ninguna persona.',
        'Nive guarda las trazas del servidor, del navegador en el sitio público y del runtime en su infraestructura privada en Railway. Jaeger no tiene un dominio público. Las trazas caducan después de 48 horas.',
      ],
    },
    consent: {
      heading: 'Telemetría que decides compartir',
      paragraphs: [
        'Con tu consentimiento, el sitio público envía mediciones de rendimiento y categorías de error predefinidas.',
        'Contamos las visitas por categoría de página e idioma. Guardamos los totales diarios en la base de datos privada de PostgreSQL de Nive en Railway. Al contar una nueva visita, eliminamos los totales de fechas de hace 90 días o más, según el calendario UTC.',
        'También registramos cuándo abres una de las páginas públicas que contamos.',
        'Tu decisión se guarda en cada navegador y no se vincula con tu cuenta. El Control Global de Privacidad (GPC) y No rastrear (DNT) tienen prioridad sobre una aceptación guardada.',
        'La telemetría del runtime de Nive y de MCP se activa por separado. El envío está desactivado de forma predeterminada. Incluye el nombre del comando o la herramienta, el resultado y la duración.',
      ],
    },
    excluded: {
      heading: 'Qué nunca incluye la telemetría',
      paragraphs: [
        'La telemetría nunca incluye el contenido de tu bóveda, montos, comercios, archivos importados ni su contenido, datos del hogar, datos de identidad, secretos ni conversaciones con tu agente.',
      ],
    },
    browserSettings: 'Usa los controles de abajo para cambiar qué comparte este navegador en el sitio público.',
    runtimeSettings: 'Usa estos comandos para administrar la telemetría del runtime de Nive y de MCP.',
    enable: 'Activa el envío.',
    disable: 'Desactiva el envío.',
    status: 'Muestra la configuración actual.',
    doNotTrack: 'Desactiva el envío del runtime de Nive y de MCP.',
  },
} as const;
