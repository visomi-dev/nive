# Nive voice guide

Use this guide when writing or reviewing copy for the Nive site, app UI and i18n catalogs, emails, and blog.

Nive speaks like someone who knows finance and software and explains both plainly, without showing off. Address the reader directly. In Mexican Spanish, use _tú_. Each piece of copy answers one question. What’s happening? What do I do next? What do I gain?

## Writing rules

1. **Make the reader the actor.** Use «Entra con tu huella o tu rostro» (ES) or “Use your fingerprint or face to sign in” (EN). Avoid «Una llave de acceso puede usar el bloqueo de pantalla para iniciar tu sesión».
2. **Name what the reader sees on their phone.** Use «huella», «rostro» and «PIN del teléfono» (ES) or “fingerprint,” “face” and “phone PIN” (EN). When you need the generic term, use «bloqueo de pantalla» or “screen lock” only as the third option. Name «llave de acceso» or “passkey” explicitly in buttons and settings. [Google’s passkey UX guide](https://developers.google.com/identity/passkeys/ux/communicating-passkeys?hl=es-419)
3. **Use one term per concept.** Follow the glossary wherever the concept appears. For example, use «bóveda» (ES) and “vault” (EN) consistently.
4. **Lead with the result.** Then say how to proceed. For errors, say what failed and give the next step. «No pudimos abrir tus datos en este equipo. Vuelve a sincronizar.» (ES) “We couldn’t open your data on this device. Try syncing again.” (EN)
5. **Write Mexican Spanish first, from scratch.** Write English separately for the same intent. «¿Cómo quieres abrir tu bóveda?» (ES) “Choose how to open your vault.” (EN)
6. **Cut stock phrases.** Use a concrete file type, amount, step, or limit. «Tu asistente de IA lee tu CSV.» (ES) “Your AI assistant reads your CSV file.” (EN) Use the [review checklist](#banned-phrases-and-patterns) for common patterns.
7. **Put technical detail where it affects a decision.** At the vault PIN choice, one line is enough. «Es más fácil de adivinar que una llave de acceso.» (ES) “It’s easier to guess than a passkey.” (EN) Put the full explanation in Help.
8. **Give buttons a verb and an object.** Use «Entrar con llave de acceso» or «Importar estado de cuenta» (ES) and “Sign in with a passkey” or “Import bank statement” (EN). Name each action when there are two paths. Avoid «Continuar» or “Continue” in that case.
9. **Cap titles at six words, descriptions at 20 words, and errors at two sentences.** An example title is «Revisa los movimientos de tu cuenta» (ES) or “Review your account transactions” (EN).

## Site copy

- Use one slogan across the site.
- Put limits such as «No se conecta a tu banco» and «No se admiten archivos PDF» in the FAQ.
- Use a short label above a heading only when it helps readers find their place. Let the content determine the number of cards or steps.

## Glossary

| Concept                              | Spanish use                             | Spanish avoid                                | English                               |
| ------------------------------------ | --------------------------------------- | -------------------------------------------- | ------------------------------------- |
| Passkey                              | llave de acceso                         | clave de acceso, passkey, llave de la bóveda | passkey                               |
| Passkey que viaja entre dispositivos | guardada en tu cuenta de Apple o Google | sincronizada, sincronizable                  | saved to your Apple or Google account |
| Vault                                | bóveda                                  | caja fuerte, espacio cifrado                 | vault                                 |
| Recovery key                         | clave de recuperación                   | llave de recuperación                        | recovery key                          |
| Transactions                         | movimientos                             | transacciones, registros                     | transactions                          |
| Ledger                               | tus cuentas / tus movimientos           | libro, registros, ledger                     | your accounts                         |
| Agent                                | tu asistente de IA                      | agente, bot, IA a secas                      | your AI assistant                     |
| Approve a plan                       | aprobar el plan                         | confirmar la propuesta                       | approve the plan                      |
| Pairing                              | vincular                                | emparejar                                    | link                                  |
| Validaciones                         | Escribe… / monto                        | Ingresa… / importe                           | Enter… / amount                       |

On first mention, add «(ChatGPT, Claude…)» where examples help the reader choose an app.

Apple and Google use «llave de acceso» in their Latin American Spanish documentation. [Apple’s iPhone guide](https://support.apple.com/es-lamr/guide/iphone/iphf538ea8d0/ios), [Google’s passkey UX guide](https://developers.google.com/identity/passkeys/ux/communicating-passkeys?hl=es-419)

Keep «clave de recuperación» for the text the reader saves to recover access to their data.

## Before and after

- **Before (EN)** “A passkey can use your device's screen lock to sign you in.”
- **After (ES)** «Entra con tu rostro, tu huella o el PIN de tu teléfono.»
- **After (EN)** “Sign in with your face, fingerprint or phone PIN.”

## Banned phrases and patterns

In a PR, check each box once you’ve ruled out these phrases and patterns in the changed copy.

- [ ] Stock marketing language such as «descubre», «potencia», «sin complicaciones», «tu aliado» and «en un solo lugar».
- [ ] Empty emphasis such as «crucial», «clave», «en el mundo actual», «llevar al siguiente nivel» and «desbloquear».
- [ ] Slogan contrasts such as «no es X, es Y», «no es solo X, es Y» and «X, no Y». Examples include «Comparte los planes, no todas tus finanzas.» and «Menos pendientes. Más claridad.»
- [ ] Two-sentence headings and repeated «Tu X. Tu Y.» formulas. Examples include «Tu dinero. Tu espacio.», «Tus finanzas, más claras. Tu vida cambia.», «Entiende tus finanzas. Planea con más calma.» and «Un lugar para tu dinero. Espacio para tu vida.»
- [ ] Vague promises, clichés, and metaphors such as «Haz espacio para tu vida.», «Make room for real life.», «Cada compra cuenta.» and «Your money has a story.»
- [ ] Forced trios of adjectives, cards, or steps, repeated ideas dressed up with synonyms, and sections that repeat the same label, two-part heading, and paragraph.
- [ ] Conclusions that dodge the point and sales claims that lack a concrete result or fact.
- [ ] Generic headings or actions such as «¿Tienes dudas? Empieza aquí.», «Empezar», «Descubre cómo funciona» and «Usar tu dispositivo».
- [ ] Exclamation marks on system screens.
