export const es = {
  nav: {
    home: 'Presentación',
    architecture: 'Arquitectura',
    docs: 'Documentación',
    ui: 'Componentes',
    foundations: 'Fundamentos de diseño',
  },
  start: 'Guía de instalación',
  openApp: 'Abrir Nive',
  menu: 'Navegación',
  language: 'Idioma',
  theme: 'Apariencia',
  themeToggle: 'Tema oscuro',
  system: 'Sistema',
  light: 'Claro',
  dark: 'Oscuro',
  skip: 'Saltar al contenido',
  source: 'Código fuente',
  backTop: 'Volver arriba',
  footerBody: 'Nive es un espacio para tus finanzas personales, construido sobre la base abierta de Visomi Stack.',
  footerExplore: 'Explora Nive',
  footerBuild: 'Instalación y código',
  repoDocs: 'Guías del repositorio',
  apiGuide: 'Guía de la API y de autenticación',
  architecture: {
    title: 'Cómo funciona Nive',
    description: 'Consulta cómo se ejecutan juntos el sitio, la app y la API, y qué funciones están previstas.',
    eyebrow: 'ARQUITECTURA',
    intro:
      'El gateway de Express sirve el sitio, la app y la API. Las reglas de negocio viven en la parte del código que las usa.',
    diagramTitle: 'Cómo se distribuyen las solicitudes',
    current: 'Disponible hoy',
    direction: 'Trabajo previsto',
    gatewayNote: 'Sirve el sitio, la app en Angular y la API. Inicia y cierra los servicios compartidos.',
    map: [
      ['Sitio web', 'Astro SSR', '/en/ · /es/'],
      ['API', 'Express', '/api/'],
      ['Aplicación', 'Angular SSR', '/en/ · /es/'],
    ],
    implementedTitle: 'Qué puedes usar hoy',
    implemented: [
      [
        'Sitio web público',
        'Astro renderiza el sitio a través del gateway Express, con rutas localizadas, recursos públicos y el catálogo de componentes.',
      ],
      [
        'Base de aplicación',
        'El gateway sirve la app en Angular junto con el sitio y la API. La app incluye versiones en ambos idiomas, ejemplos de Signal Forms y navegación adaptable.',
      ],
      [
        'Backend de identidad',
        'La API admite claves de acceso, verificación y recuperación de cuentas. Las pantallas de inicio de sesión usan las sesiones que guarda PostgreSQL.',
      ],
      [
        'Componentes compartidos',
        'Angular y Astro usan las mismas clases tipadas para sus controles nativos. Cada uno se encarga de sus interacciones.',
      ],
    ],
    directionTitle: 'Qué está previsto',
    directionIntro: 'Estos planes describen trabajo futuro.',
    future: [
      [
        'Ejecución en segundo plano',
        'Ejecutar tareas programadas y largas en un proceso independiente. Cada dominio de negocio se encarga de sus tareas.',
      ],
      [
        'Entrega en tiempo real',
        'Separar la autorización de conexiones y la entrega de eventos de las solicitudes HTTP y la ejecución en segundo plano.',
      ],
      [
        'Datos protegidos desde el cliente',
        'Explorar claves gestionadas desde el cliente y paquetes de datos cifrados. Los supuestos de seguridad, la recuperación y las garantías de producción necesitan diseño y revisión explícitos.',
      ],
    ],
    principlesTitle: 'Cómo se organiza el código',
    principles: [
      [
        'Organización por dominio',
        'Organiza el código por función de negocio y comparte el código que usan varias funciones.',
      ],
      [
        'El ejecutable se encarga del arranque',
        'Importar una aplicación no abre un puerto. El ejecutable responsable inicia y cierra los recursos del proceso.',
      ],
      [
        'Pruebas con Nx',
        'Usa Nx para ejecutar las pruebas unitarias y de navegador junto con el código que verifican.',
      ],
    ],
    nextTitle: 'Consulta el código y las guías',
    nextBody: 'Ejecuta Nive en tu equipo. Las guías del repositorio explican cómo se conectan las partes.',
  },
  docs: {
    title: 'Ejecuta Nive en tu equipo',
    description:
      'Ejecuta Nive con Node, pnpm y Nx. Explora el sitio en Astro, la app en Angular, los componentes compartidos y el gateway en Express.',
    eyebrow: 'GUÍA DE INSTALACIÓN',
    intro:
      'Ejecuta el sitio o la app en tu equipo. Puedes explorar las páginas públicas antes de configurar el inicio de sesión.',
    requirements: 'Antes de empezar',
    requirementsBody: 'Usa las versiones indicadas en el repositorio. Necesitas acceso para clonarlo.',
    stepOne: 'Clona el repositorio',
    stepOneBody: 'Clona el repositorio, abre su carpeta e instala las dependencias con las versiones fijadas.',
    stepTwo: 'Elige qué quieres ejecutar',
    stepTwoBody: 'Ejecuta un comando en la terminal y usa pnpm ports para consultar el puerto de su dirección local.',
    entries: [
      [
        'Sitio web público',
        'Servidor de desarrollo Astro. Empieza aquí para explorar el sitio y el catálogo UI.',
        'pnpm nx serve web-site',
        'http://127.0.0.1:<site>/es/',
      ],
      [
        'App en Angular',
        'Servidor de desarrollo Angular SSR, ejecutado de forma independiente.',
        'pnpm nx serve web-account --configuration=development-es',
        'http://vault.nive.localhost:<app>/es/',
      ],
      [
        'Gateway en Express',
        'Construye y monta el sitio Astro compilado y la API Express.',
        'pnpm nx serve web-gateway',
        'http://localhost:<gateway>/es/',
      ],
    ],
    authNoteTitle: 'Configura el inicio de sesión',
    authNoteBody:
      'Para habilitar el inicio de sesión, configura PostgreSQL, los secretos y los proveedores. El sitio público funciona sin esa configuración.',
    stepThree: 'Ubica los archivos del repositorio',
    stepThreeBody:
      'Cada app tiene su propio punto de entrada. Las bibliotecas compartidas reúnen el código que usa más de una app.',
    structure:
      'apps/web/site/        Sitio web Astro\napps/web/app/account/ Aplicación Angular\napps/web/api/         API Express\napps/web/gateway/     Composición HTTP\nlibs/web/frontend/ui/ Clases visuales compartidas',
    checksTitle: 'Ejecuta las pruebas',
    checksBody:
      'Usa los comandos de Nx para revisar la parte que cambiaste. Las pruebas de navegador usan el sitio compilado a través de Express.',
    nextTitle: 'Guías relacionadas',
    nextItems: [
      ['architecture', 'Entiende la arquitectura', 'Cómo se ejecutan juntas las partes y qué está previsto.'],
      ['ui', 'Explora el catálogo de componentes', 'Ejemplos reales con uso en Angular, Astro y clases compartidas.'],
      ['foundations', 'Revisa los fundamentos visuales', 'Tipografía, superficies, colores y temas claro y oscuro.'],
    ],
  },
} as const;
