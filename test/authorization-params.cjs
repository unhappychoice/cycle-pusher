module.exports = function authorizationParams(prototype) {
    return {
        params: Object.assign(Object.create(prototype), {locale: "en US"}),
        paramsProvider: () => Object.assign(Object.create(prototype), {scope: "a&b"}),
    };
};
