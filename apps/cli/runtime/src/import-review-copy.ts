const spanish = () =>
  /^es(?:[_-]|$)/i.test(process.env['LC_ALL'] ?? process.env['LC_MESSAGES'] ?? process.env['LANG'] ?? '');

export const importReviewCopy = () =>
  spanish()
    ? {
        part: (number: number, total: number) => `Revisa la parte ${number} de ${total}`,
        details: 'Exportar todas las filas para revisarlas en la terminal',
        seeDetails: '¿Ver el detalle de las filas? [s/N] ',
        yes: 's',
        counts: (added: number, already: number, decisions: number) =>
          `Nuevas: ${added} · Ya registradas: ${already} · Por decidir: ${decisions}`,
        fromTo: (start: string, end: string) => `${start} a ${end}`,
        unknownDates: 'Fechas desconocidas',
        income: 'Ingresos',
        expense: 'Gastos',
        netTransfers: 'Transferencias netas',
        rowLimit: 'Divide los estados de cuenta en grupos de hasta 12,000 filas.',
        destination: 'Elige una cuenta existente para importar más de 2,000 filas.',
        referenceLimit: 'Revisa el estado de cuenta. Una referencia bancaria aparece más de 2,000 veces.',
      }
    : {
        part: (number: number, total: number) => `Review statement part ${number} of ${total}`,
        details: 'Export all rows for review in the terminal',
        seeDetails: 'View row details? [y/N] ',
        yes: 'y',
        counts: (added: number, already: number, decisions: number) =>
          `New ${added} · Already there ${already} · Needs a decision ${decisions}`,
        fromTo: (start: string, end: string) => `${start} to ${end}`,
        unknownDates: 'Unknown dates',
        income: 'Income',
        expense: 'Expenses',
        netTransfers: 'Net transfers',
        rowLimit: 'Split the statements into groups of up to 12,000 rows.',
        destination: 'Choose an existing account to import over 2,000 rows.',
        referenceLimit: 'Check the statement. A bank reference appears more than 2,000 times.',
      };
