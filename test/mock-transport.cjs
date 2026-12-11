module.exports = function attachMockTransport(connection) {
    connection.connection = {bind() {}, unbind() {}, close() {}};
};
