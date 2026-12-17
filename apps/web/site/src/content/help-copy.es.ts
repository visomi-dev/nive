import type { HelpCopy } from './help-copy';

export const spanishHelpCopy: HelpCopy = {
  title: 'Empieza a usar Nive.',
  description:
    'Agrega tus movimientos, crea un presupuesto y mantén tus finanzas personales separadas de las del hogar.',
  availability:
    'Puedes crear una cuenta y empezar con Finanzas personales y Bóveda. Algunas funciones de abajo están previstas.',
  back: 'Volver a Nive',
  home: 'Inicio',
  open: 'Abrir la aplicación',
  topics: [
    {
      title: 'Crea tu espacio privado',
      body: 'Abre Nive y crea tu bóveda: un espacio privado para tus cuentas, presupuestos y movimientos. Puedes empezar sin crear una familia.',
    },
    {
      title: 'Guarda tu clave de recuperación',
      body: 'Necesitas tu clave de recuperación para acceder a tus datos financieros. Guarda una copia en un lugar seguro antes de continuar. Si la pierdes, restablecer tu contraseña no recuperará el acceso a esos datos.',
    },
    {
      id: 'vault-pin',
      title: 'PIN para abrir tu bóveda',
      body: 'Con una copia de tu bóveda cifrada, alguien puede probar todos los PIN de seis dígitos sin conexión.',
    },
    {
      title: 'Agrega tus cuentas',
      body: 'Agrega efectivo, cuentas bancarias y tarjetas de crédito. Indica el saldo inicial y su fecha para que tu historial empiece con el monto correcto.',
    },
    {
      title: 'Carga tus documentos',
      body: 'Importa un CSV bancario o una factura XML CFDI 4.0. Revisa los movimientos que necesiten tu atención. Nive no se conecta a tu banco y no admite archivos PDF.',
    },
    {
      title: 'Planea tus gastos',
      body: 'Revisa un presupuesto sugerido o crea el tuyo. Ajusta los montos y aprueba el plan cuando esté listo. Un presupuesto no mueve dinero ni cambia los saldos de tus cuentas.',
    },
    {
      title: 'Guarda un borrador o registra un movimiento',
      body: 'Guarda un borrador para terminarlo después, sin cambiar tus saldos. Cuando esté listo, registra el movimiento para actualizar los saldos de tus cuentas y tu historial de gastos.',
    },
    {
      title: 'Corrige un error',
      body: 'Abre un movimiento en el registro para corregirlo, revertirlo o registrar un reembolso. Nive conserva el original para que puedas ver qué cambió.',
    },
    {
      title: 'Separa las finanzas familiares',
      body: 'Crea un espacio separado para los gastos y las listas de compras del hogar. Pertenecer a una familia no da acceso a tus cuentas personales. Tú decides qué información compartir y cuándo.',
    },
  ],
};
