import { InstanceBase, InstanceStatus, Regex, runEntrypoint } from '@companion-module/base'
import { setupActions } from './actions.js'
import { BroadlinkRemote, hello } from './broadlink.js'
import { configFields } from './config.js'
import { upgradeScripts } from './upgrade.js'
import { variables } from './variables.js'

const RETRY_INTERVAL = 10000
const CHECK_INTERVAL = 30000
const POLL_INTERVAL = 500

const IR_LEARN_TIME = 15000
const RF_SWEEP_TIME = 20000
const RF_CAPTURE_TIME = 15000

const IP_REGEX = new RegExp(Regex.IP.replace(/^\/|\/$/g, ''))

const wait = async (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class Rm4ProInstance extends InstanceBase {
	remote = null
	learning = false
	timer = null
	// Increased whenever the current connection is abandoned, so that work belonging to an old one stops
	generation = 0

	async init(config) {
		this.config = config
		setupActions(this)
		this.setFeedbackDefinitions({})
		this.setVariableDefinitions(variables)
		this.startConnection()
	}

	async destroy() {
		this.stopConnection()
	}

	async configUpdated(config) {
		const changed = config.targetIp !== this.config?.targetIp
		this.config = config
		if (changed || !this.remote) this.startConnection()
	}

	getConfigFields() {
		return configFields
	}

	stopConnection() {
		this.generation++
		clearTimeout(this.timer)
		this.timer = null
		this.remote?.close()
		this.remote = null
	}

	startConnection() {
		this.stopConnection()
		const ip = this.config.targetIp?.trim()
		if (!ip || !IP_REGEX.test(ip)) {
			this.updateStatus(InstanceStatus.BadConfig, 'Enter the IP address of the RM4 Pro')
			return
		}
		this.updateStatus(InstanceStatus.Connecting)
		void this.connect(ip, this.generation)
	}

	async connect(ip, generation) {
		let remote
		try {
			remote = await BroadlinkRemote.connect(ip)
			if (generation !== this.generation) return remote.close()
			if (remote.info.isLocked) {
				remote.close()
				throw new Error('Device is locked. Turn off "Lock device" for it in the BroadLink app')
			}
			this.remote = remote
			this.lastProblem = undefined
			this.log('info', `Connected to ${remote.model} "${remote.info.name}" at ${ip} (${remote.mac})`)
			this.updateStatus(InstanceStatus.Ok)
			this.timer = setTimeout(() => void this.checkConnection(ip, generation), CHECK_INTERVAL)
		} catch (err) {
			if (generation !== this.generation) return
			// Retrying forever, so only log when the reason changes
			if (this.lastProblem !== err.message) this.log('error', `Can't connect to ${ip}: ${err.message}`)
			this.lastProblem = err.message
			this.updateStatus(InstanceStatus.ConnectionFailure, `${ip}: ${err.message}`)
			this.timer = setTimeout(() => void this.connect(ip, generation), RETRY_INTERVAL)
		}
	}

	async checkConnection(ip, generation) {
		if (!this.learning) {
			try {
				await hello(ip)
			} catch (err) {
				if (generation !== this.generation) return
				this.log('warn', `Lost contact with ${ip}: ${err.message}. Reconnecting`)
				this.startConnection()
				return
			}
		}
		if (generation !== this.generation) return
		this.timer = setTimeout(() => void this.checkConnection(ip, generation), CHECK_INTERVAL)
	}

	/** Repeat a check until it gives a result or the time is up */
	async poll(duration, check) {
		const end = Date.now() + duration
		let failures = 0
		while (Date.now() < end) {
			await wait(POLL_INTERVAL)
			try {
				const result = await check()
				failures = 0
				if (result) return result
			} catch (err) {
				// Tolerate the odd lost packet
				if (++failures >= 3) throw err
			}
		}
		return null
	}

	/** Runs a learn, returning undefined (leaving the action as it was) if no code was learned */
	async learn(type, fn) {
		const remote = this.remote
		if (!remote) {
			this.log('error', `${type} Learn: not connected to the device`)
			return undefined
		}
		if (this.learning) {
			this.log('warn', `${type} Learn: another learn is already running on this device`)
			return undefined
		}
		this.learning = true
		try {
			const code = await fn(remote)
			if (code) this.log('info', `${type} Learn: Success! The code was recorded and can now be sent out.`)
			return code || undefined
		} catch (err) {
			this.log('error', `${type} Learn failed: ${err.message}`)
			return undefined
		} finally {
			this.learning = false
		}
	}

	async learnIRCode() {
		return this.learn('IR', async (remote) => {
			await remote.enterLearning()
			this.log(
				'info',
				`IR Learn: The light on ${this.config.targetIp} should now be on. Point the remote at it and press the button within ${IR_LEARN_TIME / 1000} seconds.`,
			)
			let code
			try {
				code = await this.poll(IR_LEARN_TIME, async () => remote.checkData())
			} finally {
				if (!code) await remote.cancelLearning().catch(() => {})
			}
			if (code) this.setVariableValues({ lastIRCode: code })
			else this.log('warn', 'IR Learn: Timeout - no command received.')
			return code
		})
	}

	async learnRFCode() {
		return this.learn('RF', async (remote) => {
			if (!remote.supportsRF) throw new Error(`the ${remote.model} does not support RF`)

			let code
			try {
				await remote.sweepFrequency()
				this.log(
					'info',
					`RF Learn: The light on ${this.config.targetIp} should now be on. Hold down the button on the remote until told to let go.`,
				)
				if (!(await this.poll(RF_SWEEP_TIME, async () => remote.checkFrequency()))) {
					this.log('warn', 'RF Learn: Timeout - no frequency found.')
					return undefined
				}

				this.log('info', 'RF Learn: Frequency found, let go of the button.')
				await wait(1000)
				await remote.findRfPacket()
				this.log('info', `RF Learn: Now press the button again (short press) within ${RF_CAPTURE_TIME / 1000} seconds.`)
				code = await this.poll(RF_CAPTURE_TIME, async () => remote.checkData())
			} finally {
				if (!code) await remote.cancelSweepFrequency().catch(() => {})
			}
			if (code) this.setVariableValues({ lastRFCode: code })
			else this.log('warn', 'RF Learn: Timeout - no command received.')
			return code
		})
	}

	async sendCode(code) {
		const hex = (await this.parseVariablesInString(code ?? '')).replace(/\s/g, '')
		if (!hex || hex.length % 2 || !/^[\da-f]+$/i.test(hex)) {
			this.log('error', 'Send: the action has no valid code. Use Learn first, or enter the code as hex')
			return
		}
		if (!this.remote) {
			this.log('error', 'Send: not connected to the device')
			return
		}
		try {
			await this.remote.sendData(hex)
		} catch (err) {
			this.log('error', `Send failed: ${err.message}`)
		}
	}
}

runEntrypoint(Rm4ProInstance, upgradeScripts)
