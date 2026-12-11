const path = require('path');

const MiniCssExtractPlugin = require('mini-css-extract-plugin');

const HtmlWebpackPlugin = require('html-webpack-plugin');

module.exports = {
  entry: {
    app: path.resolve(__dirname, './src/app.ts'),
    performance: path.resolve(__dirname, './src/performance.ts'),
  },
  output: {
    path: path.resolve(__dirname, './dist'),
    filename: '[name].js',
    clean: true,
  },
  module: {
    rules: [
      {
        test: /\.bpmn$/i,
        type: 'asset/source',
      },
      {
        test: /\.[jt]s$/,
        exclude: /node_modules/,
        use: {
          loader: 'babel-loader',
          options: {
            presets: [ '@babel/preset-typescript' ]
          }
        },
      },
      {
        test: /\.css$/i,
        use: [
          process.env.NODE_ENV !== 'production'
            ? 'style-loader'
            : MiniCssExtractPlugin.loader,
          'css-loader'
        ],
      }
    ]
  },
  plugins: [
    new HtmlWebpackPlugin({
      template: './src/index.html',
      chunks: [ 'app' ]
    }),
    new HtmlWebpackPlugin({
      filename: 'performance.html',
      template: './src/performance.html',
      chunks: [ 'performance' ]
    })
  ].concat(
    process.env.NODE_ENV !== 'production'
      ? []
      : new MiniCssExtractPlugin()
  ),
  devtool: 'eval-source-map',
  devServer: {
    hot: false,
    liveReload: false
  }
};