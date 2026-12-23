export function setupActions(instance) {
    instance.setActionDefinitions({
        sendRF: {
            name: "Learn & Send RF code",
            description: "Send out RF commands and record them using the learn function.",
            learnTimeout: 50000,
            options: [
                {
                    type: 'textinput',
                    label: 'Code (Hex)',
                    id: 'code',
                }
            ],
            callback: async (action, context) => {
                await instance.sendCode(action.options.code);
            },
            learn: async (action) => {
                const newCode = await instance.learnRFCode();
                return newCode ? { code: newCode } : undefined;
            }
        },
        sendIR: {
            name: "Learn & Send IR code",
            description: "Send out IR commands and record them using the learn function.",
            learnTimeout: 30000,
            options: [
                {
                    type: 'textinput',
                    label: 'Code (Hex)',
                    id: 'code',
                }
            ],
            callback: async (action, context) => {
                await instance.sendCode(action.options.code);
            },
            learn: async (action) => {
                const newCode = await instance.learnIRCode();
                return newCode ? { code: newCode } : undefined;
            }
        },
    })
}
