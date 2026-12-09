import sdk, { Scriptable, Program, ScryptedDeviceBase, ScriptSource, ScryptedInterface, ScryptedDeviceType, ScryptedNativeId } from "@scrypted/sdk";
import { scryptedEval } from "./scrypted-eval";
import { monacoEvalDefaults } from "./monaco";
import { createScriptDevice, ScriptDeviceImpl } from "@scrypted/common/src/eval/scrypted-eval";
import { ScriptCoreNativeId } from "./script-core";

const { deviceManager } = sdk;
export const ScriptClusterLabelsKey = 'clusterLabels';

export class Script extends ScryptedDeviceBase implements Scriptable, Program, ScriptDeviceImpl {
    constructor(nativeId: ScryptedNativeId, public triggerDeviceDiscover?: (name: string, type: ScryptedDeviceType | string, interfaces: string[]) => Promise<string>) {
        super(nativeId);
    }

    async getClusterLabels(): Promise<string[]> {
        try {
            return JSON.parse(this.storage.getItem(ScriptClusterLabelsKey) || '[]');
        }
        catch (e) {
            return [];
        }
    }

    async setClusterLabels(labels: string[]): Promise<void> {
        this.storage.setItem(ScriptClusterLabelsKey, JSON.stringify(labels));
    }

    async saveScript(source: ScriptSource): Promise<void> {
        this.storage.setItem('data', JSON.stringify({
            'script.ts': source.script,
        }));

        this.triggerDeviceDiscover?.(this.providedName!, this.providedType!, this.providedInterfaces);
    }

    async loadScripts(): Promise<{ [filename: string]: ScriptSource; }> {
        try {
            const scripts = JSON.parse(this.storage.getItem('data')!);
            // currently only support 1 script
            return {
                'script.ts': {
                    name: 'Script',
                    script: scripts['script.ts'],
                    language: 'typescript',
                    monacoEvalDefaults,
                }
            }
        }
        catch (e) {
            return {
                'script.ts': {
                    name: 'Script',
                    script: '',
                    language: 'typescript',
                    monacoEvalDefaults,
                },
            }
        }
    }

    async postRunScript(defaultExport: any, refresh = false) {
        if (defaultExport) {
            let deviceInstance = defaultExport;
            // support exporting a plugin class, plugin main function,
            // or a plugin instance
            if (deviceInstance.toString().startsWith('class '))
                deviceInstance = new deviceInstance(this.nativeId);
            if (typeof deviceInstance === 'function')
                deviceInstance = await deviceInstance();
            this.handle(deviceInstance);
        }

        const allInterfaces = this.mergeHandler(this);
        if (allInterfaces.length !== 2) {
            if (refresh && this.triggerDeviceDiscover) {
                await this.triggerDeviceDiscover(this.providedName!, this.providedType!, this.providedInterfaces);
            }
            else {
                await deviceManager.onDeviceDiscovered({
                    providerNativeId: ScriptCoreNativeId,
                    nativeId: this.nativeId,
                    interfaces: allInterfaces,
                    type: ScryptedDeviceType.Unknown,
                    name: this.providedName!,
                });
            }
        }
    }

    prepareScript() {
        Object.assign(this, createScriptDevice([
            ScryptedInterface.Scriptable,
            ScryptedInterface.Program,
        ]));
    }

    async runInternal(script: string, variables?: { [name: string]: any; }, refresh = false): Promise<any> {
        this.prepareScript();

        try {
            const data = JSON.parse(this.storage.getItem('data')!);

            const { value, defaultExport } = await scryptedEval(this, script, Object.assign({
                device: this,
            }, variables));

            await this.postRunScript(defaultExport, refresh);
            return value;
        }
        catch (e) {
            this.console.error('error evaluating script', e);
            throw e;
        }
    }

    async run(variables?: { [name: string]: any; }): Promise<any> {
        const data = JSON.parse(this.storage.getItem('data')!);
        return this.runInternal(data['script.ts'], variables)
    }

    async evalScript(source: ScriptSource, variables?: { [name: string]: any }) {
        return this.runInternal(source.script!, variables, true);
    }

    // will be done at runtime
    mergeHandler(device: ScryptedDeviceBase): string[] {
        throw new Error("Method not implemented.");
    }
    handle<T>(handler?: T & object): void {
        throw new Error("Method not implemented.");
    }
    handleTypes(...interfaces: string[]): void {
        throw new Error("Method not implemented.");
    }
}
