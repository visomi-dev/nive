import type { HelpCopy } from './help-copy';

export const spanishHelpCopy: HelpCopy = {
  title: 'Empieza a usar Nive',
  description: 'Tu primer presupuesto, paso a paso.',
  back: 'Volver a Nive',
  home: 'Inicio',
  open: 'Entrar a Nive',
  topics: [
    {
      title: 'Crea tu cuenta',
      body: 'Entra con tu huella, tu rostro o el PIN de tu teléfono. También puedes usar una contraseña.',
    },
    {
      title: 'Guarda tus 12 palabras',
      body: 'Solo tus palabras pueden abrir la copia cifrada que guarda Nive. Nive no puede recuperar tus palabras. Si pierdes tus 12 palabras y todos tus dispositivos, nadie puede recuperar tus datos.',
    },
    {
      title: 'Elige cómo desbloquear tu bóveda',
      body: 'Tu bóveda es el espacio cifrado donde viven tus datos. Desbloquéala con tu huella o tu rostro; si tu dispositivo no lo permite, usa un PIN de 6 dígitos. La huella es más segura, porque un PIN es más fácil de adivinar.',
      id: 'vault-pin',
    },
    {
      title: 'Agrega tus cuentas',
      body: 'Agrega tu efectivo, tus cuentas de banco y tus tarjetas. Escribe cuánto tenía cada una en una fecha para que tus saldos empiecen bien.',
    },
    {
      title: 'Trae tus movimientos',
      body: 'Descarga tu estado de cuenta en CSV desde tu banco, o tus facturas en XML, y súbelos. Revisa lo que Nive marque antes de guardar. Por ahora no leemos PDF.',
    },
    {
      title: 'Arma tu presupuesto',
      body: 'Elige si es por semana, quincena o mes. Revisa el presupuesto que te sugerimos o crea el tuyo, y apruébalo. Un presupuesto no mueve dinero.',
    },
    {
      title: 'Registra y corrige',
      body: 'Registra un gasto cuando pase o guárdalo como borrador. Si te equivocas, corrígelo: Nive guarda el original para que veas qué cambió.',
    },
    {
      title: 'Comparte los gastos de casa',
      body: 'Crea un Hogar para los gastos compartidos. Quien se una no ve tus cuentas personales.',
    },
  ],
};
