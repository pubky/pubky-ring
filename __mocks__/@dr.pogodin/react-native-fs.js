// Native file access for tests that reach it without mocking it themselves.
module.exports = {
	__esModule: true,
	DocumentDirectoryPath: '/documents',
	LibraryDirectoryPath: '/library',
	TemporaryDirectoryPath: '/tmp',
	DownloadDirectoryPath: '/downloads',
	exists: jest.fn(async () => false),
	unlink: jest.fn(async () => undefined),
	mkdir: jest.fn(async () => undefined),
	readFile: jest.fn(async () => ''),
	writeFile: jest.fn(async () => undefined),
};
