const { BaseExceptionFilter } = require('@nestjs/core');
const { Test } = require('@nestjs/testing');
const { DockerService } = require('../../src/agent/docker.service');
const {
  HttpException,
  InternalServerErrorException,
  ValidationPipe,
} = require('@nestjs/common');
const { AppModule } = require('../../src/app.module');

process.on('disconnect', () => process.exit(0));
(async () => {
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DockerService)
    .useValue({ isAvailable: () => false })
    .compile();
  const app = module.createNestApplication({ logger: ['error'] });
  class FixtureFilter extends BaseExceptionFilter {
    catch(error, host) {
      super.catch(
        error instanceof HttpException
          ? error
          : new InternalServerErrorException(String(error)),
        host,
      );
    }
  }
  app.useGlobalFilters(new FixtureFilter(app.getHttpAdapter()));
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
  await app.listen(0, '127.0.0.1');
  process.send(await app.getUrl());
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
