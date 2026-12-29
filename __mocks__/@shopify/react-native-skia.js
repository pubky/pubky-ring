const createMockSnapshot = () => ({
	encodeToBytes: jest.fn(() => new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
	dispose: jest.fn(),
});

const createMockSurface = () => ({
	getCanvas: jest.fn(() => ({
		drawImageRectOptions: jest.fn(),
	})),
	flush: jest.fn(),
	makeImageSnapshot: jest.fn(() => createMockSnapshot()),
	dispose: jest.fn(),
});

const createMockImage = () => ({
	width: jest.fn(() => 512),
	height: jest.fn(() => 512),
	dispose: jest.fn(),
});

module.exports = {
	__esModule: true,
	FilterMode: {
		Nearest: 0,
		Linear: 1,
	},
	MipmapMode: {
		None: 0,
		Nearest: 1,
		Linear: 2,
	},
	ImageFormat: {
		JPEG: 3,
		PNG: 4,
		WEBP: 6,
	},
	Skia: {
		XYWHRect: jest.fn((x, y, width, height) => ({ x, y, width, height })),
		Data: {
			fromBytes: jest.fn(bytes => ({ bytes, dispose: jest.fn() })),
		},
		Image: {
			MakeImageFromEncoded: jest.fn(() => createMockImage()),
		},
		Surface: {
			Make: jest.fn(() => createMockSurface()),
		},
	},
};
