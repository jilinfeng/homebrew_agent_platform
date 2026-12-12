export const maxChatImages = 4;
export const maxChatImageBytes = 10 * 1024 * 1024;
export const maxChatImageTotalBytes = 32 * 1024 * 1024;
export const imageFileName = (name) => /\.(png|jpe?g)$/i.test(name);
export const chatImageTypes = ["image/png", "image/jpeg"];
