import dgram from 'node:dgram'
import { genDevice, Rm4pro } from 'node-broadlink'

const BROADLINK_PORT = 80
const COMMAND_TIMEOUT = 3000

// The device answers these when the session key is no longer valid, eg after it rebooted
const AUTH_ERRORS = new Set([-1, -2, -7])

export class BroadlinkError extends Error {
	constructor(code) {
		super(`device returned error ${code}`)
		this.code = code
	}
}

export class BroadlinkTimeout extends Error {
	constructor() {
		super('no reply from the device')
	}
}

function openSocket(ip, port) {
	return new Promise((resolve, reject) => {
		const socket = dgram.createSocket('udp4')
		socket.once('error', (err) => {
			closeSocket(socket)
			reject(err)
		})
		// Connecting means only packets from this exact device are received
		socket.connect(port, ip, () => {
			socket.removeAllListeners('error')
			resolve(socket)
		})
	})
}

function closeSocket(socket) {
	if (!socket) return
	socket.removeAllListeners()
	socket.on('error', () => {})
	try {
		socket.close()
	} catch {
		// Already closed
	}
}

function exchange(socket, packet, timeout) {
	return new Promise((resolve, reject) => {
		const finish = (fn, value) => {
			clearTimeout(timer)
			socket.removeListener('message', onMessage)
			socket.removeListener('error', onError)
			fn(value)
		}
		const onMessage = (msg) => finish(resolve, msg)
		const onError = (err) => finish(reject, err)
		const timer = setTimeout(() => finish(reject, new BroadlinkTimeout()), timeout)
		socket.on('message', onMessage)
		socket.on('error', onError)
		socket.send(packet, (err) => {
			if (err) finish(reject, err)
		})
	})
}

function buildHello(localAddress, localPort) {
	const now = new Date()
	const packet = Buffer.alloc(0x30)
	packet.writeInt32LE(Math.trunc(now.getTimezoneOffset() / -60), 0x08)
	packet.writeUInt16LE(now.getFullYear(), 0x0c)
	packet[0x0e] = now.getMinutes()
	packet[0x0f] = now.getHours()
	packet[0x10] = now.getFullYear() % 100
	packet[0x11] = now.getDay() || 7
	packet[0x12] = now.getDate()
	packet[0x13] = now.getMonth() + 1
	localAddress.split('.').forEach((byte, i) => (packet[0x18 + i] = Number(byte)))
	packet.writeUInt16LE(localPort, 0x1c)
	packet[0x26] = 6
	packet.writeUInt16LE(packet.reduce((acc, b) => acc + b, 0xbeaf) & 0xffff, 0x20)
	return packet
}

/** Ask one specific address to identify itself */
export async function hello(ip, { port = BROADLINK_PORT, timeout = 1500, attempts = 3 } = {}) {
	let lastError
	for (let i = 0; i < attempts; i++) {
		let socket
		try {
			socket = await openSocket(ip, port)
			const local = socket.address()
			const msg = await exchange(socket, buildHello(local.address, local.port), timeout)
			if (msg.length < 0x40) throw new Error('unexpected reply, is this a BroadLink device?')
			const nameBytes = msg.subarray(0x40, 0x7f)
			const end = nameBytes.indexOf(0)
			return {
				deviceType: msg.readUInt16LE(0x34),
				mac: [...msg.subarray(0x3a, 0x40)].reverse(),
				name: nameBytes.subarray(0, end === -1 ? undefined : end).toString('utf8'),
				isLocked: msg.length > 0x7f && !!msg[0x7f],
			}
		} catch (err) {
			lastError = err
		} finally {
			closeSocket(socket)
		}
	}
	throw lastError
}

/**
 * A single BroadLink remote at a fixed address.
 * node-broadlink provides the encoding, this class owns the network traffic so that
 * every command goes to the configured address, runs one at a time, and can time out.
 */
export class BroadlinkRemote {
	#ip
	#port
	#info
	#timeout
	#device
	#socket
	#queue = Promise.resolve()
	#closed = false

	static async connect(ip, { port = BROADLINK_PORT, timeout = COMMAND_TIMEOUT } = {}) {
		const info = await hello(ip, { port })
		const remote = new BroadlinkRemote(ip, port, info, timeout)
		if (info.isLocked) return remote
		try {
			await remote.#enqueue(() => remote.#authenticate())
		} catch (err) {
			remote.close()
			throw err
		}
		return remote
	}

	constructor(ip, port, info, timeout) {
		this.#ip = ip
		this.#port = port
		this.#info = info
		this.#timeout = timeout
	}

	get info() {
		return this.#info
	}
	get mac() {
		return this.#info.mac.map((b) => b.toString(16).padStart(2, '0')).join(':')
	}
	get model() {
		return this.#device?.model || 'RM4 Pro'
	}
	get supportsRF() {
		return typeof this.#device?.sweepFrequency === 'function'
	}

	close() {
		this.#closed = true
		closeSocket(this.#socket)
		this.#socket = undefined
	}

	#createDevice() {
		const { deviceType, mac, name, isLocked } = this.#info
		const host = { address: this.#ip, port: this.#port }
		let device = genDevice(deviceType, host, mac, name, isLocked)
		if (!device.model) {
			// Newer hardware revision than the library knows of, treat it as an RM4 Pro like the module always has
			closeSocket(device.socket)
			device = new Rm4pro(host, mac, deviceType, 'RM4 Pro', 'Broadlink', name, isLocked)
		}
		// All traffic goes through our own socket
		closeSocket(device.socket)
		if (typeof device.enterLearning !== 'function') {
			throw new Error(`the device at this address is a ${device.model}, not a remote`)
		}
		device.sendPacket = async (payload, command) => this.#sendPacket(device, payload, command)
		return device
	}

	async #authenticate() {
		// A fresh device object starts from the default key, which is what auth requires
		const device = this.#createDevice()
		await device.auth()
		this.#device = device
	}

	async #sendPacket(device, buffer, command = 0x6a) {
		if (this.#closed) throw new Error('connection closed')
		device.count = (device.count + 1) & 0xffff

		const payload = Buffer.concat([buffer, Buffer.alloc((16 - (buffer.length % 16)) % 16)])
		const header = Buffer.alloc(0x38)
		Buffer.from([0x5a, 0xa5, 0xaa, 0x55, 0x5a, 0xa5, 0xaa, 0x55]).copy(header)
		header.writeUInt16LE(device.deviceType, 0x24)
		header.writeUInt16LE(command, 0x26)
		header.writeUInt16LE(device.count, 0x28)
		Buffer.from(device.mac).reverse().copy(header, 0x2a)
		Buffer.from(device.id).copy(header, 0x30)
		header.writeUInt16LE(payload.reduce((acc, b) => acc + b, 0xbeaf) & 0xffff, 0x34)
		const packet = Buffer.concat([header, device.encrypt(payload)])
		packet.writeUInt16LE(packet.reduce((acc, b) => acc + b, 0xbeaf) & 0xffff, 0x20)

		this.#socket ??= await openSocket(this.#ip, this.#port)
		let response
		try {
			response = await exchange(this.#socket, packet, this.#timeout)
		} catch (err) {
			// Use a new socket next time, so that a late reply can't be mistaken for the answer to another command
			closeSocket(this.#socket)
			this.#socket = undefined
			throw err
		}
		if (response.length < 0x38) throw new Error('unexpected short reply')
		const code = response.readInt16LE(0x22)
		if (code !== 0) throw new BroadlinkError(code)
		return response
	}

	#enqueue(fn) {
		const result = this.#queue.then(fn)
		this.#queue = result.catch(() => {})
		return result
	}

	#run(fn) {
		return this.#enqueue(async () => {
			if (!this.#device) await this.#authenticate()
			try {
				return await fn(this.#device)
			} catch (err) {
				if (err instanceof BroadlinkError && AUTH_ERRORS.has(err.code)) {
					// The command was refused, so it is safe to log in again and repeat it
					await this.#authenticate()
					return fn(this.#device)
				}
				if (err instanceof BroadlinkTimeout) {
					// It may or may not have been carried out. Don't repeat it, as that could press a power toggle twice,
					// but log in again before the next command
					this.#device = undefined
				}
				throw err
			}
		})
	}

	sendData(hex) {
		return this.#run((d) => d.sendData(hex))
	}
	enterLearning() {
		return this.#run((d) => d.enterLearning())
	}
	cancelLearning() {
		return this.#run((d) => d.cancelLearning())
	}
	sweepFrequency() {
		return this.#run((d) => d.sweepFrequency())
	}
	checkFrequency() {
		return this.#run((d) => d.checkFrequency())
	}
	cancelSweepFrequency() {
		return this.#run((d) => d.cancelSweepFrequency())
	}
	findRfPacket() {
		return this.#run((d) => d.findRfPacket())
	}
	/** Returns the learned code as hex, or null if nothing was received yet */
	async checkData() {
		try {
			const data = await this.#run((d) => d.checkData())
			return data?.length ? data.toString('hex') : null
		} catch (err) {
			// The device reports an error until a code has been captured
			if (err instanceof BroadlinkError) return null
			throw err
		}
	}
}
