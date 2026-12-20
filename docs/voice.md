# Nive voice guide

Use this guide when writing or reviewing copy for the Nive site, app UI and i18n catalogs, emails, and blog.

Nive speaks like a friend who’s good with money. Write clearly and calmly, without lecturing. Use everyday words, address the reader as _tú_ in Mexican Spanish, and give example amounts in pesos. Describe what the reader gains first, then how to do it and why it’s safe. Keep promises within what Nive controls.

## Writing rules

1. **Make the reader the actor.** Use «Entra con tu huella o tu rostro» (ES) or “Use your fingerprint or face to sign in” (EN). Avoid «Una llave de acceso puede usar el bloqueo de pantalla para iniciar tu sesión».
2. **Name what the reader sees on their phone.** Use «huella», «rostro» and «PIN del teléfono» (ES) or “fingerprint,” “face” and “phone PIN” (EN). When you need the generic term, use «bloqueo de pantalla» or “screen lock” only as the third option. Name «llave de acceso» or “passkey” explicitly in buttons and settings. [Google’s passkey UX guide](https://developers.google.com/identity/passkeys/ux/communicating-passkeys?hl=es-419)
3. **Use one term per concept.** Follow the glossary wherever the concept appears. Use «bóveda» (ES) and “vault” (EN) in security copy. Elsewhere, refer to the reader’s data or space.
4. **Lead with the result.** Then say how to proceed. For errors, say what failed and give the next step. «No pudimos abrir tus datos en este equipo. Vuelve a sincronizar.» (ES) “We couldn’t open your data on this device. Try syncing again.” (EN)
5. **Write Mexican Spanish first, from scratch.** Write English separately for the same intent. «Elige cómo desbloquear tu bóveda» (ES) “Choose how to unlock your vault.” (EN)
6. **Cut stock phrases.** Use a concrete file type, amount, step, or limit. «Tu asistente de IA lee tu CSV.» (ES) “Your AI assistant reads your CSV file.” (EN) Use the [review checklist](#banned-phrases-and-patterns) for common patterns.
7. **Put technical detail where it affects a decision.** At the vault PIN choice, one line is enough. «Es más fácil de adivinar que una llave de acceso.» (ES) “It’s easier to guess than a passkey.” (EN) Put the full explanation in Help.
8. **Give buttons a verb and an object.** Use «Entrar con llave de acceso» or «Importar estado de cuenta» (ES) and “Sign in with a passkey” or “Import bank statement” (EN). Name each action when there are two paths. Avoid «Continuar» or “Continue” in that case.
9. **Cap titles at six words, descriptions at 20 words, and errors at two sentences.** An example title is «Revisa los movimientos de tu cuenta» (ES) or “Review your account transactions” (EN).

## Site copy

- Use one slogan across the site.
- Put limits such as «No se conecta a tu banco» and «No se admiten archivos PDF» in the FAQ.
- Use a short label above a heading only when it helps readers find their place. Let the content determine the number of cards or steps.

## Glossary

| Concept                      | Spanish use                             | Spanish avoid                                                                                | English                                |
| ---------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------- |
| Passkey                      | llave de acceso                         | clave de acceso, passkey, llave de la bóveda                                                 | passkey                                |
| Passkey saved across devices | guardada en tu cuenta de Apple o Google | sincronizada, sincronizable                                                                  | saved to your Apple or Google account  |
| Private data and workspace   | tus datos, tu espacio privado           | bóveda in general copy                                                                       | your data, your private space          |
| Vault security               | bóveda                                  | caja fuerte                                                                                  | vault                                  |
| Lock or unlock               | desbloquear, bloquear                   | abrir la bóveda, bloquear la bóveda as the default action label                              | unlock, lock                           |
| Recovery key                 | clave de recuperación (6 palabras)      | frase de recuperación, llave de recuperación, archivo de recuperación as the name of the key | recovery key (six words)               |
| Transactions                 | movimientos                             | transacciones, registros                                                                     | transactions                           |
| Ledger                       | tus cuentas, tus movimientos            | libro, registros, ledger                                                                     | your accounts, your transactions       |
| AI assistant                 | tu asistente de IA, then tu asistente   | agente, bot, cliente MCP, servidor MCP                                                       | your AI assistant, then your assistant |
| Bank statement               | estado de cuenta (en CSV)               | CSV on its own                                                                               | bank statement (CSV)                   |
| Invoice                      | factura (XML)                           | XML de CFDI 4.0 in general copy                                                              | invoice (XML)                          |
| Budget schedule              | quincena, semana o mes                  | periodo where the specific schedule fits                                                     | half-month, week or month              |
| Available amount             | te queda                                | restante, por gastar del presupuesto                                                         | what’s left                            |
| Account creation             | Crear mi cuenta                         | Crear mi bóveda                                                                              | Create my account                      |
| Approve a plan               | aprobar el plan                         | confirmar la propuesta                                                                       | approve the plan                       |
| Pairing                      | vincular                                | emparejar                                                                                    | link                                   |
| Validation                   | Escribe… / monto                        | Ingresa… / importe                                                                           | Enter… / amount                        |

Use «asistente de IA» on the first mention on a screen and «asistente» after that. Name brands only in installation instructions for a specific app. Keep «MCP» and technical file details in technical guides or setup instructions where they identify a compatibility requirement.

Reserve «bóveda» for unlocking and locking, PIN and passkey setup, the recovery key, linked devices, and the Household key. Use «clave de recuperación» for the six words and name a separate file only when the user actually needs to identify it. For a bank statement, say «Descárgalo en CSV desde la app o el portal de tu banco».

Apple and Google use «llave de acceso» in their Latin American Spanish documentation. [Apple’s iPhone guide](https://support.apple.com/es-lamr/guide/iphone/iphf538ea8d0/ios), [Google’s passkey UX guide](https://developers.google.com/identity/passkeys/ux/communicating-passkeys?hl=es-419)

## Before and after

- **Before (EN)** “A passkey can use your device's screen lock to sign you in.”
- **After (ES)** «Entra con tu rostro, tu huella o el PIN de tu teléfono.»
- **After (EN)** “Sign in with your face, fingerprint or phone PIN.”

## Banned phrases and patterns

In a PR, check each box once you’ve ruled out these phrases and patterns in the changed copy.

- [ ] Stock marketing language such as «descubre», «potencia», «sin complicaciones», «tu aliado» and «en un solo lugar».
- [ ] Empty emphasis such as «crucial», «clave», «en el mundo actual», «llevar al siguiente nivel» and figurative uses of «desbloquear».
- [ ] Slogan contrasts such as «no es X, es Y», «no es solo X, es Y» and «X, no Y». Examples include «Comparte los planes, no todas tus finanzas.» and «Menos pendientes. Más claridad.»
- [ ] Two-sentence headings and repeated «Tu X. Tu Y.» formulas. Examples include «Tu dinero. Tu espacio.», «Tus finanzas, más claras. Tu vida cambia.», «Entiende tus finanzas. Planea con más calma.» and «Un lugar para tu dinero. Espacio para tu vida.»
- [ ] Vague promises, clichés, and metaphors such as «Haz espacio para tu vida.», «Make room for real life.», «Cada compra cuenta.» and «Your money has a story.»
- [ ] Forced trios of adjectives, cards, or steps, repeated ideas dressed up with synonyms, and sections that repeat the same label, two-part heading, and paragraph.
- [ ] Conclusions that dodge the point and sales claims that lack a concrete result or fact.
- [ ] Generic headings or actions such as «¿Tienes dudas? Empieza aquí.», «Empezar», «Descubre cómo funciona» and «Usar tu dispositivo».
- [ ] Exclamation marks on system screens.
