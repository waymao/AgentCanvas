/** An error whose message is safe and useful to show to the person. */
export class HttpError extends Error {
	readonly statusCode: number
	constructor(statusCode: number, message: string) {
		super(message)
		this.statusCode = statusCode
	}
}
